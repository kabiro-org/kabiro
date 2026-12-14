import { describe, expect, test } from "bun:test";
import { openKabiroPreview } from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-runtime-context";
import {
  kabiroDarkTheme,
  kabiroTheme,
  kabiroThemeIDForMode,
  parseKabiroThemeMessage,
} from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-theme";
import {
  isTreeTouchClick,
  treeTouchGesture,
} from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-tree-touch";
import { luminance } from "../../../../../test/support/visual-contrast";
import { scheduleWarmup, type WarmupEnvironment } from "../../app/desktop/desktop-space-state";
import {
  isThemePreference,
  readStoredThemePreference,
  resolveThemePreference,
  THEME_STORAGE_KEY,
  writeStoredThemePreference,
} from "../../app/ui/theme";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import {
  closeWorkspaceTabState,
  followStagingPromotion,
  openWorkspaceTabState,
  selectedWorkspaceTab,
  type WorkspaceTab,
  workspaceTabRuntimeURL,
} from "../../shared/workspace-tabs";
import { appResponseNotice, boundedCause, previewStatus } from "../runtime/runtime-workspace-state";
import { pruneMap } from "./compute-access";
import { CHUNK_BYTES, createWorkspaceContainerFiles } from "./container-files";
import { developmentPreviewMessage, selectedSourcePreparation } from "./ide-messages";

const ATTEMPT_ID = "01994a7d-0000-7000-8000-000000000001";
const WORKSPACE_ID = "01994a7d-0000-7000-8000-000000000002";

describe("preview-status", () => {
  const app = { label: "App", port: 3000, state: "ready" };

  test.each([
    [
      "starting compute",
      { attempt: { state: "starting" }, app, waited: 5_000, phase: "loading" as const },
      { headlineContains: "Starting preview" },
    ],
    [
      "paused workspace",
      { attempt: { state: "paused" }, app, waited: 0, phase: "loading" as const },
      { headline: "Waking preview…", detailContains: "as soon as the app responds" },
    ],
    [
      "running compute waiting",
      { attempt: { state: "ready" }, app, waited: 5_000, phase: "loading" as const },
      { headline: "Waiting for the app on port 3000…" },
    ],
    [
      "running compute slow",
      { attempt: { state: "ready" }, app, waited: 31_000, phase: "loading" as const },
      {
        headline: "The app on port 3000 hasn't responded yet. You can keep waiting.",
        detailContains: "Still waiting",
      },
    ],
    ["generic opening", { waited: 0, phase: "loading" as const }, { headline: "Opening preview…" }],
    [
      "generic slow",
      { waited: 31_000, phase: "loading" as const },
      { headline: "Preview is taking longer than usual. You can keep waiting." },
    ],
    [
      "capacity wait",
      {
        attempt: { state: "starting", computeWait: "capacity" },
        waited: 0,
        phase: "loading" as const,
      },
      { headlineContains: "available workspace" },
    ],
  ])("loading state: %s", (_label, input, expected) => {
    const status = previewStatus(input);
    if ("headline" in expected && expected.headline)
      expect(status.headline).toBe(expected.headline);
    if ("headlineContains" in expected && expected.headlineContains)
      expect(status.headline).toContain(expected.headlineContains);
    if ("detailContains" in expected && expected.detailContains)
      expect(status.detail).toContain(expected.detailContains);
  });

  test("failure causes, exited processes, unreachable vs refused, 5xx notice, and bounded logs", () => {
    for (const [process, cause] of [
      [{ state: "failed", exitCode: 1 }, "exited with code 1"],
      [{ state: "stopped" }, "isn't running"],
    ] as const) {
      const status = previewStatus({
        attempt: { state: "ready" },
        app: { ...app, process },
        waited: 1_000,
        phase: "failed",
      });
      expect(status.cause).toContain(cause);
      expect(status.detail).toContain("restarts automatically");
    }

    expect(
      previewStatus({
        attempt: { state: "failed", failure: "Health check timed out after 120 s" },
        app,
        waited: 1_000,
        phase: "failed",
        unreachable: true,
      }).cause,
    ).toBe("Health check timed out after 120 s");

    const unreachable = previewStatus({
      attempt: { state: "ready" },
      app,
      waited: 60_000,
      phase: "failed",
      unreachable: true,
    });
    expect(unreachable.cause).toContain("port 3000");
    expect(unreachable.cause).toContain("health check");
    const refused = previewStatus({ attempt: { state: "ready" }, app, waited: 0, phase: "failed" });
    expect(refused.cause).toContain("Could not reach the preview");
    expect(refused.detail).toContain("reloading the view");

    expect(appResponseNotice(503, app)).toContain("returned HTTP 503");
    expect(appResponseNotice(503, app)).toContain("(:3000)");
    expect(appResponseNotice(200, app)).toBeUndefined();
    expect(appResponseNotice(undefined, app)).toBeUndefined();

    const longLog = `restore failed: ${"criu failed: type NOTIFY errno 0 log file /var/lib/sysbox/store ".repeat(20)}`;
    const bounded = previewStatus({
      attempt: { state: "starting", failure: longLog },
      waited: 0,
      phase: "failed",
    }).cause;
    expect(bounded?.length).toBeLessThanOrEqual(241);
    expect(bounded?.endsWith("…")).toBe(true);
    expect(boundedCause("App exited with code 7: missing configuration")).toBe(
      "App exited with code 7: missing configuration",
    );
  });
});

describe("workspace-tabs", () => {
  const ticket: WorkspaceTab = { id: "ticket:1", view: "ticket", label: "Ticket" };
  const ide: WorkspaceTab = { id: "ide:1", view: "ide", label: "IDE" };
  const preview: WorkspaceTab = { id: "preview:1", view: "preview", label: "Preview" };

  test("staging promotions retarget only matching Staging tabs and never development tabs", () => {
    const website = {
      ...preview,
      id: "preview:staging:project:app",
      appChannel: "app",
      attemptID: "old",
    };
    const forms = {
      ...preview,
      id: "preview:staging:project:app-forms",
      appChannel: "app-forms",
      attemptID: "old",
    };
    const devForms = {
      ...preview,
      id: "preview:app:dev:app-forms",
      appChannel: "app-forms",
      attemptID: "dev",
    };
    expect(
      followStagingPromotion(
        { tabs: [website, forms, devForms], activeTabID: forms.id },
        "project",
        "new",
      ),
    ).toEqual({
      tabs: [{ ...website, attemptID: "new" }, { ...forms, attemptID: "new" }, devForms],
      activeTabID: forms.id,
    });

    const staging = { ...preview, id: "preview:staging:project", attemptID: "old" };
    const dev = {
      ...preview,
      id: "preview:development",
      appChannel: "app",
      attemptID: "ticket-runtime",
    };
    const state = { tabs: [ticket, ide, staging, dev], activeTabID: ticket.id };
    expect(followStagingPromotion(state, "project", undefined)).toBe(state);
    expect(followStagingPromotion(state, "other-project", "new")).toBe(state);
    const next = followStagingPromotion(state, "project", "new");
    expect(next).toEqual({
      tabs: [ticket, ide, { ...staging, attemptID: "new" }, dev],
      activeTabID: ticket.id,
    });
    expect(followStagingPromotion(next, "project", "new")).toBe(next);
    expect(followStagingPromotion({ tabs: [ticket, ide] }, "project", "new").tabs).toEqual([
      ticket,
      ide,
    ]);
  });

  test("open, replace compute, close active/background tabs, and runtime URLs", () => {
    const opened = openWorkspaceTabState({ tabs: [ticket] }, { ...ticket, label: "Renamed" });
    expect(opened.tabs).toEqual([{ ...ticket, label: "Renamed" }]);
    expect(selectedWorkspaceTab(opened)?.label).toBe("Renamed");

    const first = { ...ide, id: "ide:personal:project", attemptID: "attempt-old" };
    const second = { ...first, attemptID: "attempt-new" };
    const replaced = openWorkspaceTabState(
      { tabs: [ticket, first], activeTabID: ticket.id },
      second,
    );
    expect(replaced.tabs).toEqual([ticket, second]);
    expect(selectedWorkspaceTab(replaced)?.attemptID).toBe("attempt-new");

    expect(
      closeWorkspaceTabState({ tabs: [ticket, ide, preview], activeTabID: ide.id }, ide.id),
    ).toMatchObject({
      state: { tabs: [ticket, preview], activeTabID: preview.id },
      next: preview,
    });
    expect(
      closeWorkspaceTabState({ tabs: [ticket, ide], activeTabID: ide.id }, ticket.id),
    ).toMatchObject({
      state: { tabs: [ide], activeTabID: ide.id },
      next: ide,
    });

    for (const [tab, embed, expected] of [
      [
        { ...ide, workspaceID: "workspace-1" },
        false,
        "/api/developer-ide/access?workspace=workspace-1",
      ],
      [
        { ...ide, workspaceID: "workspace-1", attemptID: "old" },
        true,
        "/api/developer-ide/access?embed=1&workspace=workspace-1",
      ],
      [{ ...ide, attemptID: "attempt-1" }, false, undefined],
      [{ ...ide, attemptID: "attempt-1" }, true, undefined],
      [
        { ...preview, attemptID: "attempt-2" },
        false,
        "/api/runtime-access?path=%2Fruntime%2Fattempt-2%2Fapp%2F",
      ],
      [
        { ...preview, attemptID: "attempt-2", appChannel: "web" },
        false,
        "/api/runtime-access?path=%2Fruntime%2Fattempt-2%2Fpreview%2Fweb%2F",
      ],
      [ide, false, undefined],
      [ticket, false, undefined],
    ] as const) {
      expect(workspaceTabRuntimeURL(tab, embed)).toBe(expected);
    }
  });
});

describe("workspace-warmup", () => {
  function fakeEnvironment(constrainedFn = () => false) {
    const waiting = new Map<string, () => void>();
    const hook = (name: string) => (run: () => void) => {
      waiting.set(name, run);
      return () => {
        if (waiting.get(name) === run) waiting.delete(name);
      };
    };
    const environment: WarmupEnvironment = {
      constrained: constrainedFn,
      afterLoad: hook("load"),
      whenIdle: hook("idle"),
    };
    const fire = (name: string) => {
      const run = waiting.get(name);
      waiting.delete(name);
      run?.();
    };
    return { environment, fire, waiting };
  }

  test("schedules prefetch/warm on idle, skips warm when constrained, and cancels on stop", () => {
    const desktop = fakeEnvironment();
    const calls1: string[] = [];
    scheduleWarmup({
      prefetch: () => calls1.push("prefetch"),
      warm: () => calls1.push("warm"),
      environment: desktop.environment,
    });
    expect(calls1).toEqual([]);
    desktop.fire("load");
    expect(calls1).toEqual([]);
    desktop.fire("idle");
    desktop.fire("idle");
    expect(calls1).toEqual(["prefetch", "warm"]);
    expect(desktop.waiting.size).toBe(0);

    let constrained = false;
    for (const [initial, flipAfterLoad] of [
      [true, false],
      [false, true],
    ] as const) {
      constrained = initial;
      const fake = fakeEnvironment(() => constrained);
      const calls: string[] = [];
      scheduleWarmup({
        prefetch: () => calls.push("prefetch"),
        warm: () => calls.push("warm"),
        environment: fake.environment,
      });
      fake.fire("load");
      if (flipAfterLoad) constrained = true;
      fake.fire("idle");
      expect(calls).toEqual(["prefetch"]);
      expect(fake.waiting.size).toBe(0);
    }

    const stopped = fakeEnvironment();
    const calls3: string[] = [];
    const stop = scheduleWarmup({
      prefetch: () => calls3.push("prefetch"),
      warm: () => calls3.push("warm"),
      environment: stopped.environment,
    });
    stopped.fire("load");
    stop();
    stopped.fire("idle");
    expect(calls3).toEqual([]);
    expect(stopped.waiting.size).toBe(0);
  });
});

describe("selected-source-preparation", () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

  test("debounces selection, bounds concurrency to latest pending project, and recovers after failure/close", async () => {
    const debouncedCalls: string[] = [];
    const debounced = selectedSourcePreparation(async (id) => void debouncedCalls.push(id));
    debounced.select("initial");
    await Bun.sleep(300);
    expect(debouncedCalls).toEqual([]);
    debounced.select(undefined);
    await Bun.sleep(500);
    expect(debouncedCalls).toEqual([]);
    debounced.select("chosen");
    await Bun.sleep(800);
    expect(debouncedCalls).toEqual(["chosen"]);
    debounced.close();

    const first = Promise.withResolvers<void>();
    const queuedCalls: string[] = [];
    const queued = selectedSourcePreparation(async (id) => {
      queuedCalls.push(id);
      if (id === "a") await first.promise;
    }, 0);
    queued.select("a");
    await tick();
    for (const id of ["b", "c", "d"]) queued.select(id);
    await tick();
    expect(queuedCalls).toEqual(["a"]);
    first.resolve();
    await tick();
    expect(queuedCalls).toEqual(["a", "d"]);
    queued.select("d");
    await tick();
    expect(queuedCalls).toHaveLength(2);
    queued.close();

    const failingFirst = Promise.withResolvers<void>();
    const failCalls: string[] = [];
    const failing = selectedSourcePreparation(async (id) => {
      failCalls.push(id);
      if (id === "a") await failingFirst.promise;
      throw new Error("Denied");
    }, 0);
    failing.select("a");
    await tick();
    failing.select("b");
    failing.select(undefined);
    failingFirst.resolve();
    await tick();
    expect(failCalls).toEqual(["a"]);
    failing.select("c");
    await tick();
    expect(failCalls).toEqual(["a", "c"]);
    failing.select("d");
    failing.close();
    await tick();
    expect(failCalls).toHaveLength(2);
  });
});

describe("source-review", () => {
  test("sourceReviewURL and forgejoSsoURL validate, rewrite, and reject unsafe URLs", () => {
    expect(sourceReviewURL("http://127.0.0.1:33030/owned/project/pulls/7")).toBe(
      "http://127.0.0.1:33030/owned/project/pulls/7/files",
    );
    expect(
      sourceReviewURL(
        "https://forge.example/prefix/owned/project/pulls/12/?tab=conversation#latest",
      ),
    ).toBe("https://forge.example/prefix/owned/project/pulls/12/files");
    for (const bad of [
      undefined,
      "",
      "javascript:alert(1)",
      "https://secret@forge.example/a/b/pulls/1",
      "https://forge.example/a/b",
      "https://forge.example/a/b/pulls/0",
    ])
      expect(sourceReviewURL(bad)).toBeUndefined();

    expect(forgejoSsoURL("https://git.kabiro.local/org/repo/pulls/2/files")).toBe(
      "https://git.kabiro.local/user/oauth2/Kabiro?redirect_to=%2Forg%2Frepo%2Fpulls%2F2%2Ffiles",
    );
    expect(forgejoSsoURL("https://git.kabiro.local/org/repo/actions/runs/5?job=1")).toBe(
      "https://git.kabiro.local/user/oauth2/Kabiro?redirect_to=%2Forg%2Frepo%2Factions%2Fruns%2F5%3Fjob%3D1",
    );
    expect(
      forgejoSsoURL("https://git.kabiro.local/user/oauth2/Kabiro?redirect_to=%2Forg%2Frepo"),
    ).toBe("https://git.kabiro.local/user/oauth2/Kabiro?redirect_to=%2Forg%2Frepo");
    expect(forgejoSsoURL("javascript:alert(1)")).toBeUndefined();
  });
});

describe("IDE messages, themes, touch gestures, and app theme preference", () => {
  test("openKabiroPreview resolves origin without referrer and developmentPreviewMessage validates shape", async () => {
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    const targets: string[] = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: `http://user.1.h3000.editor.runtime.localhost:3000/editor/${ATTEMPT_ID}/1/`,
        },
        parent: { postMessage: (_message: unknown, target: string) => targets.push(target) },
      },
    });
    Object.defineProperty(globalThis, "document", { configurable: true, value: { referrer: "" } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => Response.json({ kabiroOrigin: "http://127.0.0.1:3000" }),
    });
    try {
      await openKabiroPreview(
        { workspaceID: WORKSPACE_ID, attemptID: ATTEMPT_ID },
        "app-worker",
        "Worker monitor",
      );
      expect(targets).toEqual(["http://127.0.0.1:3000"]);
    } finally {
      if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
      else Reflect.deleteProperty(globalThis, "document");
      if (origFetch) Object.defineProperty(globalThis, "fetch", origFetch);
    }

    const valid = {
      type: "kabiro:open-development-preview" as const,
      attemptID: ATTEMPT_ID,
      workspaceID: WORKSPACE_ID,
      process: "app-worker",
      label: "Worker monitor",
    };
    expect(developmentPreviewMessage(valid)).toEqual(valid);
    expect(developmentPreviewMessage({ ...valid, process: "ide", label: "IDE" })).toBeUndefined();
    expect(
      developmentPreviewMessage({
        type: "kabiro:open-development-preview",
        attemptID: ATTEMPT_ID,
        process: "app",
        label: "App",
      }),
    ).toBeUndefined();
  });

  test("IDE themes satisfy contrast, token palettes, and host theme message parsing", () => {
    const colors: Readonly<Record<string, string>> = kabiroTheme.json.colors;
    const light = (key: string) => {
      const value = colors[key];
      expect(value).toMatch(/^#[a-f0-9]{6}$/i);
      if (!value) throw new Error(`Missing IDE color ${key}`);
      return luminance(
        [1, 3, 5].map((start) => Number.parseInt(value.slice(start, start + 2), 16)),
      );
    };
    const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

    const barBg = light("activityBar.background");
    for (const fg of ["activityBar.foreground", "activityBar.inactiveForeground"])
      expect(contrast(barBg, light(fg))).toBeGreaterThanOrEqual(3);

    const lineNum = light("editorLineNumber.foreground");
    for (const bg of ["editor.background", "editor.lineHighlightBackground"])
      expect(contrast(light(bg), lineNum)).toBeGreaterThanOrEqual(4.5);

    expect(kabiroTheme.json.semanticHighlighting).toBe(true);
    expect(kabiroTheme.json.tokenColors.length).toBeGreaterThan(100);
    expect(Object.keys(kabiroTheme.json.semanticTokenColors).length).toBeGreaterThan(10);
    expect(kabiroDarkTheme.uiTheme).toBe("vs-dark");
    expect(kabiroDarkTheme.json.semanticHighlighting).toBe(true);
    expect(kabiroDarkTheme.json.tokenColors.length).toBeGreaterThan(100);

    expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "dark" })).toBe("dark");
    expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "light" })).toBe("light");
    expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "sepia" })).toBeUndefined();
    expect(parseKabiroThemeMessage({ type: "other", theme: "dark" })).toBeUndefined();
    expect(kabiroThemeIDForMode("light")).toBe("kabiro-light");
    expect(kabiroThemeIDForMode("dark")).toBe("kabiro-dark");
  });

  test("IDE tree touch gesture activates once on primary tap and ignores scroll/cancel/non-touch", () => {
    const pointer = {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      clientX: 12,
      clientY: 24,
    };
    const gesture = treeTouchGesture();
    gesture.down(pointer, "kabiro-workspace://owned/package.json");
    expect(gesture.up({ ...pointer, clientX: 14 })).toBe("kabiro-workspace://owned/package.json");
    expect(gesture.up(pointer)).toBeUndefined();

    for (const changed of [
      { clientY: 40 },
      { pointerId: 2 },
      { isPrimary: false },
      { pointerType: "mouse" },
    ]) {
      const g = treeTouchGesture();
      g.down(pointer, "original");
      expect(g.up({ ...pointer, ...changed })).toBeUndefined();
    }
    const canceled = treeTouchGesture();
    canceled.down(pointer, "original");
    canceled.cancel();
    expect(canceled.up(pointer)).toBeUndefined();

    expect(isTreeTouchClick({ pointerType: "touch" } as unknown as Event)).toBe(true);
    expect(
      isTreeTouchClick({ sourceCapabilities: { firesTouchEvents: true } } as unknown as Event),
    ).toBe(true);
    expect(isTreeTouchClick({ pointerType: "mouse" } as unknown as Event)).toBe(false);
    expect(isTreeTouchClick({} as Event)).toBe(false);
  });

  test("theme preference validates, resolves deterministically, and persists overrides", () => {
    for (const [val, ok] of [
      ["system", true],
      ["light", true],
      ["dark", true],
      ["auto", false],
      [null, false],
    ] as const)
      expect(isThemePreference(val)).toBe(ok);

    expect(resolveThemePreference("light", true)).toBe("light");
    expect(resolveThemePreference("dark", false)).toBe("dark");
    expect(resolveThemePreference("system", false)).toBe("light");
    expect(resolveThemePreference("system", true)).toBe("dark");

    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    expect(readStoredThemePreference(storage)).toBe("system");
    for (const pref of ["dark", "light"] as const) {
      writeStoredThemePreference(pref, storage);
      expect(store.get(THEME_STORAGE_KEY)).toBe(pref);
      expect(readStoredThemePreference(storage)).toBe(pref);
    }
    writeStoredThemePreference("system", storage);
    expect(store.has(THEME_STORAGE_KEY)).toBe(false);
    expect(readStoredThemePreference(storage)).toBe("system");
  });
});

describe("workspace container files & compute access helpers", () => {
  const files = createWorkspaceContainerFiles(
    {} as Parameters<typeof createWorkspaceContainerFiles>[0],
    {} as Parameters<typeof createWorkspaceContainerFiles>[1],
    {} as Parameters<typeof createWorkspaceContainerFiles>[2],
  );

  test.each([
    ["context invalid uuid", () => files.context("user-1", "not-a-uuid")],
    ["read relative path", () => files.read("user-1", { workspaceID: WORKSPACE_ID, path: "rel" })],
    [
      "list negative offset",
      () => files.list("user-1", { workspaceID: WORKSPACE_ID, path: "/", offset: -1 }),
    ],
    [
      "mutate invalid action",
      () =>
        files.mutate("user-1", {
          requestID: "bad",
          workspaceID: WORKSPACE_ID,
          path: "/a",
          action: "mkdir",
        }),
    ],
    [
      "begin invalid transfer",
      () =>
        files.begin("user-1", {
          requestID: "bad",
          workspaceID: WORKSPACE_ID,
          path: "/a",
          direction: "download",
        }),
    ],
    ["status invalid id", () => files.status("user-1", "not-a-uuid")],
    ["upload negative offset", () => files.upload("user-1", ATTEMPT_ID, -1, new Uint8Array())],
    [
      "upload oversized chunk",
      () => files.upload("user-1", ATTEMPT_ID, 0, new Uint8Array(CHUNK_BYTES + 1)),
    ],
    ["download invalid limit", () => files.download("user-1", ATTEMPT_ID, 0, CHUNK_BYTES + 1)],
    ["commit invalid id", () => files.commit("user-1", "not-a-uuid")],
    ["release invalid id", () => files.release("user-1", "not-a-uuid")],
  ])("async boundary validation rejects Promise without sync throw: %s", async (_label, invoke) => {
    const promise = invoke();
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toThrow();
  });

  test("pruneMap enforces both inclusive and strict limits on removable entries only", () => {
    const m = new Map<string, boolean>([
      ["a", true],
      ["b", false],
      ["c", true],
      ["d", true],
    ]);
    pruneMap(m, 3, (removable) => removable, false);
    expect([...m.keys()]).toEqual(["b", "c", "d"]);
    pruneMap(m, 3, (removable) => removable, true);
    expect([...m.keys()]).toEqual(["b", "d"]);
  });
});
