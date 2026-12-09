import { describe, expect, mock, test } from "bun:test";
import { activityNavigationMessage } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-activity-message";
import { AgentFollowGate } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-agent-follow";
import { KabiroEditingActivity } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-editing-activity";
import {
  KabiroSourceClient,
  SourceResponseError,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-source-client";
import { workspaceResource } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-files";
import { KabiroWorkspaceLabels } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-labels";
import type { SourceTransport } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-source-client";
import { KabiroWorkspaceFileSearch } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-workspace-file-search";
import { KabiroWriteContext } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-write-context";
import { kabiroWriterLabel } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-writer-label";
import type { StatusBarEntry } from "../../deploy/theia-ide/node_modules/@theia/core/lib/browser/status-bar/status-bar";
import URI from "../../deploy/theia-ide/node_modules/@theia/core/lib/common/uri";
import { FileStat } from "../../deploy/theia-ide/node_modules/@theia/filesystem/lib/common/files";

const statusBarWrites: Array<{ id: string; entry: StatusBarEntry }> = [];
function latestStatusBarEntry() {
  const write = statusBarWrites.at(-1);
  if (!write) throw new Error("Status bar did not receive the updated entry");
  return write.entry;
}
mock.module(
  "../../deploy/theia-ide/node_modules/@theia/core/lib/browser/status-bar/status-bar",
  () => ({
    StatusBarImpl: class {
      async setElement(id: string, entry: StatusBarEntry) {
        statusBarWrites.push({ id, entry });
      }
    },
  }),
);
const markdownInputs: string[] = [];
mock.module(
  "../../deploy/theia-ide/node_modules/@theia/monaco-editor-core/esm/vs/base/browser/markdownRenderer",
  () => ({
    renderAsPlaintext(value: { value: string }) {
      markdownInputs.push(value.value);
      return "Settings overridden for this session";
    },
  }),
);
const { KabiroStatusBar } = await import(
  "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-status-bar"
);

function stubFileSearchTransport(
  tree: Record<string, Array<{ name: string; kind: "file" | "directory" }>>,
): SourceTransport {
  return {
    async request(_workspaceID, operation, body) {
      if (operation !== "list") throw new Error(`Unexpected operation: ${operation}`);
      const path = typeof body["path"] === "string" ? body["path"] : "";
      return { entries: tree[path] ?? [] };
    },
    watch() {
      return () => {};
    },
  };
}

describe("developer IDE file search", () => {
  test("KabiroWorkspaceFileSearch adapts @theia/file-search to kabiro-workspace:// with fuzzy ranking", async () => {
    const transport = stubFileSearchTransport({
      "": [
        { name: "src", kind: "directory" },
        { name: "node_modules", kind: "directory" },
        { name: "README.md", kind: "file" },
      ],
      src: [
        { name: "invoice-export.ts", kind: "file" },
        { name: "index.ts", kind: "file" },
      ],
      node_modules: [{ name: "should-be-skipped.ts", kind: "file" }],
    });

    const search = new KabiroWorkspaceFileSearch(transport);
    const results = await search.find("invexp", {
      rootUris: ["kabiro-workspace://ws-1/"],
      limit: 10,
    });

    expect(results).toEqual(["kabiro-workspace://ws-1/src/invoice-export.ts"]);

    const all = await search.find("", { rootUris: ["kabiro-workspace://ws-1/"], limit: 10 });
    expect(all).toEqual([
      "kabiro-workspace://ws-1/README.md",
      "kabiro-workspace://ws-1/src/index.ts",
      "kabiro-workspace://ws-1/src/invoice-export.ts",
    ]);
  });
});

describe("developer IDE editing activity and write context", () => {
  test("input stays with its original Workspace and heartbeats never replace queued editing", async () => {
    const sent: unknown[] = [];
    const reporter = new KabiroEditingActivity(async (...args) => {
      sent.push(args.slice(0, 3));
      return true;
    });
    reporter.confirm("buffer-a", 3);
    reporter.confirm("explorer-b", 7);
    reporter.queue("buffer-a", "edit");
    reporter.queue("buffer-a", "heartbeat");
    reporter.queue("explorer-b", "heartbeat");
    await reporter.flush("buffer-a");
    await reporter.flush("explorer-b");
    expect(sent).toEqual([
      ["buffer-a", 3, "edit"],
      ["explorer-b", 7, "heartbeat"],
    ]);
    reporter.close();
  });

  test("authority changes discard pending signals and old responses cannot erase a newer epoch", async () => {
    const release = Promise.withResolvers<boolean>();
    const sent: unknown[] = [];
    let firstSignal: AbortSignal | undefined;
    const reporter = new KabiroEditingActivity(async (workspace, epoch, kind, signal) => {
      sent.push([workspace, epoch, kind]);
      if (epoch === 2) {
        firstSignal = signal;
        return release.promise;
      }
      return true;
    });
    reporter.confirm("a", 1);
    reporter.queue("a", "edit");
    reporter.confirm("a", 2);
    await reporter.flush("a");
    expect(sent).toHaveLength(0);
    reporter.queue("a", "edit");
    const pending = reporter.flush("a");
    reporter.confirm("a", 3);
    expect(firstSignal?.aborted).toBe(true);
    reporter.queue("a", "heartbeat");
    release.resolve(false);
    await pending;
    await reporter.flush("a");
    expect(sent).toEqual([
      ["a", 2, "edit"],
      ["a", 3, "heartbeat"],
    ]);
    reporter.queue("a", "edit");
    reporter.close();
    await reporter.flush("a");
    expect(sent).toHaveLength(2);
  });

  test("Theia process controls fail closed and ignore stale Workspace writer responses", () => {
    const context = new KabiroWriteContext();
    let updates = 0;
    const subscription = context.subscribe(() => updates++);
    expect(context.allows("first")).toBe(false);
    context.select("first");
    context.confirm("first", true);
    expect(context.allows("first")).toBe(true);
    context.select("second");
    context.confirm("first", true);
    expect(context.allows("first")).toBe(false);
    expect(context.allows("second")).toBe(false);
    context.confirm("second", true);
    expect(context.allows("second")).toBe(true);
    context.confirm("second", false);
    expect(context.allows("second")).toBe(false);
    expect(updates).toBe(5);
    subscription.dispose();
    context.select(undefined);
    expect(updates).toBe(5);
  });
});

describe("developer IDE writer labels and presentation", () => {
  test("writer labels distinguish the human holder from the Agent commissioner and handoff requester", () => {
    const actor = { user: { id: "anna", name: "Anna" }, delegated: false };
    expect(kabiroWriterLabel({ state: "human", canWrite: false, actor })).toBe(
      "Anna is editing. Files remain available to read.",
    );
    expect(kabiroWriterLabel({ state: "agent", canWrite: false, actor })).toBe(
      "Agent working · requested by Anna. Observation mode.",
    );
    expect(
      kabiroWriterLabel({
        state: "handoff",
        canWrite: false,
        actor,
        requester: { id: "ben", name: "Ben" },
      }),
    ).toBe("Transferring editing to Ben. Existing files are preserved.");
    expect(kabiroWriterLabel({ state: "human", canWrite: true, actor })).toBe(
      "You are editing this implementation.",
    );
  });

  test("missing identity never invents an owner or changes writing authority", () => {
    expect(kabiroWriterLabel({ state: "human", canWrite: false, actor: {} })).toContain(
      "Another developer",
    );
    expect(kabiroWriterLabel({ state: "agent", canWrite: false })).toBe(
      "Agent working. Observation mode.",
    );
    expect(kabiroWriterLabel({ state: "unassigned", canWrite: false })).toBe(
      "Editing is available.",
    );
    expect(
      kabiroWriterLabel({
        state: "agent",
        canWrite: false,
        actor: { user: { name: "Anna" }, delegated: true },
      }),
    ).toBe("Agent working · delegated by Anna. Observation mode.");
    expect(
      kabiroWriterLabel({
        state: "agent",
        canWrite: false,
        actor: { user: { name: "Anna" }, workState: "uncertain" },
      }),
    ).toBe("Agent outcome unconfirmed · requested by Anna. Observation mode.");
  });

  test("a stopped Turn with unconfirmed Agent Stop is not presented as settled editing", () => {
    expect(
      kabiroWriterLabel({
        state: "agent",
        canWrite: false,
        stopPending: true,
        actor: { user: { name: "Anna" }, workState: "stopped" },
      }),
    ).toBe("Agent Stop unconfirmed. Check Stop in this Ticket. Files remain available to read.");
  });

  test("Workspace names and file captions retain their original immutable source identity", async () => {
    const client = {
      async presentation(workspaceID: string) {
        return { workspaceID, label: `Ticket · ${workspaceID === "one" ? "First" : "Second"}` };
      },
    } as KabiroSourceClient;
    const labels = new KabiroWorkspaceLabels(client);
    const first = new URI("kabiro-workspace://one/");
    const originalFile = first.resolve("src/app.ts");
    const second = new URI("kabiro-workspace://two/");
    expect(labels.getName(first)).toBe("Source · one");
    await labels.prepare("one");
    await labels.prepare("two");
    expect(labels.getName(first)).toBe("Ticket · First");
    expect(labels.getName(second)).toBe("Ticket · Second");
    expect(labels.canHandle(FileStat.dir(first))).toBeGreaterThan(10);
    expect(labels.getName(FileStat.dir(first))).toBe("Ticket · First");
    expect(labels.getName({ kind: "uriIconReference", id: "folder", uri: first })).toBe(
      "Ticket · First",
    );
    expect(labels.getName(originalFile)).toBeUndefined();
    expect(labels.getLongName(originalFile)).toBe("Ticket · First/src/app.ts");
    expect(labels.getDetails(originalFile)).toBe("Ticket · First");
    expect(labels.canHandle(new URI("file:///src/app.ts"))).toBe(0);
    expect(originalFile.toString()).toBe("kabiro-workspace://one/src/app.ts");
  });

  test("a display-name outage preserves the exact source identity rather than blocking files", async () => {
    const labels = new KabiroWorkspaceLabels({
      async presentation() {
        throw new SourceResponseError(503);
      },
    } as unknown as KabiroSourceClient);
    await labels.prepare("one");
    expect(labels.getName(new URI("kabiro-workspace://one/"))).toBe("Source · one");
  });

  test("Workspace presentation is a scoped read and rejects mismatched or empty identities", async () => {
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
  });
});

describe("developer IDE activity navigation", () => {
  test("IDE navigation accepts scoped relative source and bounded read-only diff snapshots", () => {
    const message = {
      type: "kabiro:open-activity",
      id: crypto.randomUUID(),
      workspaceID: crypto.randomUUID(),
      path: "src/app #1.ts",
      kind: "file",
    } as const;
    expect(activityNavigationMessage(message)).toEqual(message);
    const resource = new URI(`kabiro-workspace://${message.workspaceID}/`).resolve(message.path);
    expect(workspaceResource(resource)).toEqual({
      workspaceID: message.workspaceID,
      path: message.path,
    });
    expect(
      activityNavigationMessage({ ...message, kind: "diff", diff: "-before\n+after" }),
    ).toBeDefined();
    for (const value of [
      { ...message, workspaceID: "other/../scope" },
      { ...message, path: "../other.ts" },
      { ...message, path: "/etc/passwd" },
      { ...message, path: ".git/config" },
      { ...message, path: "src//app.ts" },
      { ...message, path: "file:///etc/passwd" },
      { ...message, kind: "execute" },
      { ...message, kind: "diff" },
      { ...message, kind: "diff", diff: "+".repeat(64_001) },
    ])
      expect(activityNavigationMessage(value)).toBeUndefined();
  });

  test("IDE navigation accepts a follow target with a line and rejects a bad line", () => {
    const message = {
      type: "kabiro:open-activity",
      id: crypto.randomUUID(),
      workspaceID: crypto.randomUUID(),
      path: "src/app.ts",
      kind: "follow",
      line: 12,
    } as const;
    expect(activityNavigationMessage(message)).toEqual(message);
    expect(activityNavigationMessage({ ...message, line: undefined })).toBeDefined();
    for (const line of [0, -1, 1.5, 10_000_001, "3"])
      expect(activityNavigationMessage({ ...message, line })).toBeUndefined();
  });

  test("following waits for a quiet editor, keeps only the newest target and obeys the switch", () => {
    let clock = 1_000;
    const gate = new AgentFollowGate<string>(() => clock, 4_000);
    gate.offer("first");
    expect(gate.take()).toBe("first");
    gate.interact();
    gate.offer("second");
    gate.offer("third");
    clock += 3_999;
    expect(gate.take()).toBeUndefined();
    clock += 1;
    expect(gate.take()).toBe("third");
    expect(gate.take()).toBeUndefined();
    gate.setFollowing(false);
    gate.offer("ignored");
    clock += 10_000;
    expect(gate.take()).toBeUndefined();
    expect(gate.waiting).toBe(false);
    gate.setFollowing(true);
    gate.offer("again");
    expect(gate.take()).toBe("again");
  });
});

describe("developer IDE status bar", () => {
  test("rich status hovers keep their commands and explicit accessibility names", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
    class ElementFixture {
      textContent = "Project language tools";
    }
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: ElementFixture });
    const status = Object.create(KabiroStatusBar.prototype) as InstanceType<typeof KabiroStatusBar>;
    try {
      const tooltip = { value: "**Settings**", isTrusted: { enabledCommands: ["openSettings"] } };
      await status.setElement("session", {
        alignment: 0,
        text: "$(warning) Session Preferences (1)",
        tooltip,
        command: "openSettings",
      });
      const written = latestStatusBarEntry();
      expect(written.accessibilityInformation?.label).toBe(
        "Session Preferences (1), Settings overridden for this session",
      );
      expect(written.tooltip).toBe(tooltip);
      expect(written.command).toBe("openSettings");
      expect(markdownInputs).toEqual(["**Settings**"]);
      const content = new ElementFixture() as unknown as HTMLElement;
      await status.setElement("language", { alignment: 0, text: "$(bracket)", tooltip: content });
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
    } finally {
      if (previous) Object.defineProperty(globalThis, "HTMLElement", previous);
      else Reflect.deleteProperty(globalThis, "HTMLElement");
    }
  });
});
