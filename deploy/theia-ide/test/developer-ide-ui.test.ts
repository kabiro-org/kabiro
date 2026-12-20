import { describe, expect, mock, test } from "bun:test";
import {
  KabiroSourceClient,
  SourceResponseError,
  type SourceTransport,
} from "../kabiro-ide-extension/lib/browser/kabiro-source-client";
import { workspaceResource } from "../kabiro-ide-extension/lib/browser/kabiro-workspace-files";
import {
  activityNavigationMessage,
  onParentMessage,
} from "../kabiro-ide-extension/src/browser/kabiro-parent-context";
import { kabiroWriterLabel } from "../kabiro-ide-extension/src/browser/kabiro-runtime-context";
import { KabiroWorkspaceFileSearch } from "../kabiro-ide-extension/lib/browser/kabiro-workspace-search";
import type { StatusBarEntry } from "../node_modules/@theia/core/lib/browser/status-bar/status-bar";
import URI from "../node_modules/@theia/core/lib/common/uri";
import { FileStat } from "../node_modules/@theia/filesystem/lib/common/files";

const statusBarWrites: Array<{ id: string; entry: StatusBarEntry }> = [];
const latestStatusBarEntry = () => {
  const w = statusBarWrites.at(-1);
  if (!w) throw new Error("Missing status bar write");
  return w.entry;
};
mock.module("../node_modules/@theia/core/lib/browser/status-bar/status-bar", () => ({
  StatusBarImpl: class {
    async setElement(id: string, entry: StatusBarEntry) {
      statusBarWrites.push({ id, entry });
    }
  },
}));
mock.module("../node_modules/@theia/navigator/lib/browser/navigator-model", () => ({
  FileNavigatorModel: class {},
}));
mock.module("../node_modules/@theia/navigator/lib/browser/navigator-tree", () => ({
  FileNavigatorTree: class {},
  WorkspaceNode: { is: () => false },
}));
mock.module("../node_modules/@theia/navigator/lib/browser/navigator-widget", () => ({
  FileNavigatorWidget: class {},
}));
mock.module("../node_modules/@theia/filesystem/lib/browser/file-tree", () => ({
  FileNode: { is: () => false },
}));
const markdownInputs: string[] = [];
mock.module(
  "../node_modules/@theia/monaco-editor-core/esm/vs/base/browser/markdownRenderer",
  () => ({
    renderAsPlaintext: (v: { value: string }) => {
      markdownInputs.push(v.value);
      return "Settings overridden for this session";
    },
  }),
);
const { KabiroStatusBar } = await import("../kabiro-ide-extension/src/browser/kabiro-status-bar");
const { KabiroWorkspaceLabels } = await import(
  "../kabiro-ide-extension/lib/browser/kabiro-workspace-integration"
);

async function withGlobals<T>(
  overrides: Record<string, unknown>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = Object.keys(overrides).map(
    (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
  );
  for (const [k, v] of Object.entries(overrides))
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  try {
    return await fn();
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
}

describe("developer IDE file search, labels, and presentation", () => {
  test("KabiroWorkspaceFileSearch adapts @theia/file-search with fuzzy ranking and caching", async () => {
    let calls = 0;
    const transport: SourceTransport = {
      async request(_ws, op) {
        expect(op).toBe("files");
        if (++calls > 1) throw new Error("Expected single cached files RPC");
        return {
          files: ["README.md", "src/index.ts", "src/invoice-export.ts", ".kabiro-save-1234"],
          truncated: false,
        };
      },
      readRaw: async () => {
        throw new Error("unused");
      },
      writeRaw: async () => {
        throw new Error("unused");
      },
      watch: () => () => {},
    };
    const search = new KabiroWorkspaceFileSearch(transport);
    expect(
      await search.find("invexp", { rootUris: ["kabiro-workspace://ws-1/"], limit: 10 }),
    ).toEqual(["kabiro-workspace://ws-1/src/invoice-export.ts"]);
    expect(await search.find("", { rootUris: ["kabiro-workspace://ws-1/"], limit: 10 })).toEqual([
      "kabiro-workspace://ws-1/README.md",
      "kabiro-workspace://ws-1/src/index.ts",
      "kabiro-workspace://ws-1/src/invoice-export.ts",
    ]);
  });

  test.each([
    [{ state: "human" as const, canWrite: true }, "You are editing"],
    [{ state: "human" as const, canWrite: false }, "Read-only · Observation mode"],
    [{ state: "agent" as const, canWrite: false }, "Agent working · Observation mode"],
    [{ state: "unavailable" as const, canWrite: false }, "Workspace unavailable"],
  ])("writer label formats %o as %s", (status, expected) => {
    expect(kabiroWriterLabel(status)).toBe(expected);
  });

  test("Workspace labels, presentation validation, and read coalescing", async () => {
    const labels = new KabiroWorkspaceLabels({
      async presentation(workspaceID: string) {
        return { workspaceID, label: `Ticket · ${workspaceID === "one" ? "First" : "Second"}` };
      },
    } as KabiroSourceClient);
    const [first, second] = [
      new URI("kabiro-workspace://one/"),
      new URI("kabiro-workspace://two/"),
    ];
    const file = first.resolve("src/app.ts");
    expect(labels.getName(first)).toBe("Source · one");
    await Promise.all([labels.prepare("one"), labels.prepare("two")]);
    expect(labels.getName(first)).toBe("Ticket · First");
    expect(labels.getName(second)).toBe("Ticket · Second");
    expect(labels.canHandle(FileStat.dir(first))).toBeGreaterThan(10);
    expect(labels.getName(FileStat.dir(first))).toBe("Ticket · First");
    expect(labels.getName({ kind: "uriIconReference", id: "folder", uri: first })).toBe(
      "Ticket · First",
    );
    expect(labels.getName(file)).toBeUndefined();
    expect(labels.getLongName(file)).toBe("Ticket · First/src/app.ts");
    expect(labels.getDetails(file)).toBe("Ticket · First");
    expect(labels.canHandle(new URI("file:///src/app.ts"))).toBe(0);

    const outage = new KabiroWorkspaceLabels({
      async presentation() {
        throw new SourceResponseError(503);
      },
    } as unknown as KabiroSourceClient);
    await outage.prepare("one");
    expect(outage.getName(first)).toBe("Source · one");

    const root = new URL("https://editor.invalid/editor/owned/1/");
    const expected = "11111111-1111-4111-8111-111111111111";
    for (const [value, valid] of [
      [{ workspaceID: expected, label: "Personal · Example" }, true],
      [{ workspaceID: "other", label: "Wrong Workspace" }, false],
      [{ workspaceID: expected, label: "" }, false],
    ] as const) {
      const client = new KabiroSourceClient(root, async (url, options) => {
        expect(String(url)).toBe(`${root}__kabiro/workspaces/${expected}/source/context`);
        expect(options?.credentials).toBe("same-origin");
        expect(options?.cache).toBe("no-store");
        expect(options?.body).toBeUndefined();
        return Response.json(value);
      });
      if (valid) expect(await client.presentation(expected)).toEqual(value);
      else await expect(client.presentation(expected)).rejects.toThrow("presentation is invalid");
    }

    const calls: string[] = [];
    const client = new KabiroSourceClient(
      new URL("https://editor.example.test/editor/"),
      async (url) => {
        const op = new URL(String(url)).pathname.split("/").pop() ?? "";
        calls.push(op);
        return op === "context"
          ? Response.json({ workspaceID: "ws-1", label: "Personal · App" })
          : Response.json({ ok: true, count: calls.length });
      },
    );
    const [a, b, c] = await Promise.all([
      client.request("ws-1", "stat", { path: "" }),
      client.request("ws-1", "stat", { path: "" }),
      client.presentation("ws-1"),
    ]);
    await client.presentation("ws-1");
    expect(a).toEqual(b);
    expect(c.label).toBe("Personal · App");
    expect(calls).toEqual(["stat", "context"]);
    await client.writeRaw("ws-1", "README.md", new TextEncoder().encode("hi"), "");
    await client.request("ws-1", "stat", { path: "" });
    expect(calls).toEqual(["stat", "context", "write", "stat"]);
  });
});

describe("developer IDE parent bus, activity navigation, and status bar", () => {
  test("parent-message bus attaches once, filters origins, and buffers early frames", async () => {
    const listeners: Array<(e: MessageEvent<unknown>) => void> = [];
    const parentRef = {};
    const pendingOrigin = Promise.withResolvers<Response>();
    await withGlobals(
      {
        window: {
          parent: parentRef,
          location: {
            href: "https://editor.invalid/editor/owned/1/",
            pathname: "/editor/owned/1/",
          },
          addEventListener: (_t: string, fn: (e: MessageEvent<unknown>) => void) =>
            listeners.push(fn),
          removeEventListener: (_t: string, fn: (e: MessageEvent<unknown>) => void) => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
          },
        },
        document: { referrer: "" },
        fetch: () => pendingOrigin.promise,
      },
      async () => {
        const seen: unknown[] = [];
        const stopA = onParentMessage("kabiro:set-theme", (d) => seen.push(["theme", d]));
        const stopB = onParentMessage("kabiro:refresh-runtime", (d) => seen.push(["refresh", d]));
        expect(listeners).toHaveLength(1);
        const dispatch = listeners[0];
        if (!dispatch) throw new Error("Missing listener");
        for (const [origin, data] of [
          ["https://evil.invalid", { type: "kabiro:set-theme", theme: "dark" }],
          ["https://kabiro.example", { type: "kabiro:set-theme", theme: "dark" }],
          ["https://kabiro.example", { type: "kabiro:refresh-runtime" }],
        ] as const)
          dispatch({ source: parentRef, origin, data } as MessageEvent<unknown>);
        expect(seen).toEqual([]);
        pendingOrigin.resolve(Response.json({ kabiroOrigin: "https://kabiro.example" }));
        await Bun.sleep(0);
        expect(seen).toEqual([
          ["theme", { type: "kabiro:set-theme", theme: "dark" }],
          ["refresh", { type: "kabiro:refresh-runtime" }],
        ]);
        stopA();
        expect(listeners).toHaveLength(1);
        stopB();
        expect(listeners).toHaveLength(0);
      },
    );
  });

  test("IDE navigation validates file, diff, and follow targets", () => {
    const msg = {
      type: "kabiro:open-activity",
      id: crypto.randomUUID(),
      workspaceID: crypto.randomUUID(),
      path: "src/app #1.ts",
      kind: "file",
    } as const;
    expect(activityNavigationMessage(msg)).toEqual(msg);
    expect(
      workspaceResource(new URI(`kabiro-workspace://${msg.workspaceID}/`).resolve(msg.path)),
    ).toEqual({ workspaceID: msg.workspaceID, path: msg.path });
    expect(
      activityNavigationMessage({ ...msg, kind: "diff", diff: "-before\n+after" }),
    ).toBeDefined();
    expect(
      activityNavigationMessage({ ...msg, path: "src/app.ts", kind: "follow", line: 12 }),
    ).toBeDefined();
    expect(
      activityNavigationMessage({ ...msg, path: "src/app.ts", kind: "follow", line: undefined }),
    ).toBeDefined();
    for (const bad of [
      { ...msg, workspaceID: "other/../scope" },
      { ...msg, path: "../other.ts" },
      { ...msg, path: "/etc/passwd" },
      { ...msg, path: ".git/config" },
      { ...msg, path: "src//app.ts" },
      { ...msg, path: "file:///etc/passwd" },
      { ...msg, kind: "execute" },
      { ...msg, kind: "diff" },
      { ...msg, kind: "diff", diff: "+".repeat(64_001) },
      ...[0, -1, 1.5, 10_000_001, "3"].map((line) => ({
        ...msg,
        path: "src/app.ts",
        kind: "follow",
        line,
      })),
    ])
      expect(activityNavigationMessage(bad)).toBeUndefined();
  });

  test("rich status hovers keep commands and explicit accessibility names", async () => {
    class ElementFixture {
      textContent = "Project language tools";
    }
    await withGlobals({ HTMLElement: ElementFixture }, async () => {
      const status = Object.create(KabiroStatusBar.prototype) as InstanceType<
        typeof KabiroStatusBar
      >;
      const tooltip = { value: "**Settings**", isTrusted: { enabledCommands: ["openSettings"] } };
      await status.setElement("session", {
        alignment: 0,
        text: "$(warning) Session Preferences (1)",
        tooltip,
        command: "openSettings",
      });
      expect(latestStatusBarEntry().accessibilityInformation?.label).toBe(
        "Session Preferences (1), Settings overridden for this session",
      );
      expect(latestStatusBarEntry().tooltip).toBe(tooltip);
      expect(latestStatusBarEntry().command).toBe("openSettings");
      expect(markdownInputs).toEqual(["**Settings**"]);
      await status.setElement("language", {
        alignment: 0,
        text: "$(bracket)",
        tooltip: new ElementFixture() as unknown as HTMLElement,
      });
      expect(latestStatusBarEntry().accessibilityInformation?.label).toBe("Project language tools");
      let calls = 0;
      await status.setElement("lazy", {
        alignment: 0,
        text: "Details",
        tooltip: () => {
          calls++;
          return "Lazy content";
        },
      });
      expect(calls).toBe(0);
      expect(latestStatusBarEntry().accessibilityInformation?.label).toBe("Details");
      const explicit = {
        alignment: 0,
        text: "$(warning)",
        accessibilityInformation: { label: "Original name", role: "button" },
      };
      await status.setElement("explicit", explicit);
      expect(latestStatusBarEntry()).toBe(explicit);
    });
  });
});
