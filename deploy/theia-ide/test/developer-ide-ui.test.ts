import { describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  KabiroSourceClient,
  SourceResponseError,
  type SourceTransport,
} from "../kabiro-ide-extension/lib/browser/kabiro-source-client";
import { workspaceResource } from "../kabiro-ide-extension/lib/browser/kabiro-workspace-files";
import { KabiroWorkspaceLabels } from "../kabiro-ide-extension/lib/browser/kabiro-workspace-labels";
import {
  AgentFollowGate,
  activityNavigationMessage,
} from "../kabiro-ide-extension/src/browser/kabiro-activity-message";
import { KabiroWorkspaceFileSearch } from "../kabiro-ide-extension/src/browser/kabiro-workspace-file-search";
import { kabiroWriterLabel } from "../kabiro-ide-extension/src/browser/kabiro-runtime-context";
import type { StatusBarEntry } from "../node_modules/@theia/core/lib/browser/status-bar/status-bar";
import URI from "../node_modules/@theia/core/lib/common/uri";
import { FileStat } from "../node_modules/@theia/filesystem/lib/common/files";

const statusBarWrites: Array<{ id: string; entry: StatusBarEntry }> = [];
function latestStatusBarEntry() {
  const write = statusBarWrites.at(-1);
  if (!write) throw new Error("Status bar did not receive the updated entry");
  return write.entry;
}
mock.module("../node_modules/@theia/core/lib/browser/status-bar/status-bar", () => ({
  StatusBarImpl: class {
    async setElement(id: string, entry: StatusBarEntry) {
      statusBarWrites.push({ id, entry });
    }
  },
}));
const markdownInputs: string[] = [];
mock.module(
  "../node_modules/@theia/monaco-editor-core/esm/vs/base/browser/markdownRenderer",
  () => ({
    renderAsPlaintext(value: { value: string }) {
      markdownInputs.push(value.value);
      return "Settings overridden for this session";
    },
  }),
);
const { KabiroStatusBar } = await import("../kabiro-ide-extension/src/browser/kabiro-status-bar");

function stubFileSearchTransport(files: string[]): SourceTransport {
  let calls = 0;
  return {
    async request(_workspaceID, operation) {
      if (operation !== "files") throw new Error(`Unexpected operation: ${operation}`);
      calls += 1;
      if (calls > 1) throw new Error("Expected single cached files RPC");
      return { files, truncated: false };
    },
    watch() {
      return () => {};
    },
  };
}

describe("developer IDE file search", () => {
  test("KabiroWorkspaceFileSearch adapts @theia/file-search to kabiro-workspace:// with fuzzy ranking", async () => {
    const transport = stubFileSearchTransport([
      "README.md",
      "src/index.ts",
      "src/invoice-export.ts",
      ".kabiro-save-1234",
    ]);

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

describe("developer IDE writer labels and presentation", () => {
  test.each([
    [{ state: "human" as const, canWrite: true }, "You are editing"],
    [{ state: "human" as const, canWrite: false }, "Read-only · Observation mode"],
    [{ state: "agent" as const, canWrite: false }, "Agent working · Observation mode"],
    [{ state: "unavailable" as const, canWrite: false }, "Workspace unavailable"],
  ])("writer label formats %o as %s", (status, expected) => {
    expect(kabiroWriterLabel(status)).toBe(expected);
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

  test("static IDE server serves precompressed assets, no-cache HTML/extensions.json, and rejects traversal/POST", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kabiro-static-ide-"));
    const server = http.createServer();
    try {
      await writeFile(path.join(dir, "index.html"), "<html>ok</html>");
      await writeFile(path.join(dir, "extensions.json"), "[]");
      await writeFile(path.join(dir, "bundle.js"), "console.log(1);");
      await writeFile(path.join(dir, "bundle.js.br"), Buffer.from("br-bytes"));
      await writeFile(path.join(dir, "bundle.js.gz"), Buffer.from("gz-bytes"));
      await writeFile(path.join(dir, "chunk-ABCD1234.js"), "export const x = 1;");
      const mod = (await import(new URL("../static-server.mjs", import.meta.url).href)) as {
        createStaticIdeHandler(rootDir: string): Promise<http.RequestListener>;
      };
      const handler = await mod.createStaticIdeHandler(dir);
      server.on("request", (req, res) => void handler(req, res));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      const root = await fetch(`${base}/`, { headers: { "accept-encoding": "identity" } });
      expect(root.status).toBe(200);
      expect(root.headers.get("cache-control")).toBe("no-cache");
      const rootEtag = root.headers.get("etag");
      expect(rootEtag).toMatch(/^W\/"[a-z]+-[0-9a-f]+-[0-9a-f]+"$/);
      expect(await root.text()).toBe("<html>ok</html>");

      const notModified = await fetch(`${base}/`, {
        headers: { "accept-encoding": "identity", "if-none-match": rootEtag ?? "" },
      });
      expect(notModified.status).toBe(304);
      expect(await notModified.text()).toBe("");

      const exts = await fetch(`${base}/extensions.json`, {
        headers: { "accept-encoding": "identity" },
      });
      expect(exts.status).toBe(200);
      expect(exts.headers.get("cache-control")).toBe("no-cache");

      // Unhashed bundle.js must NOT be immutable, and must still emit Vary: Accept-Encoding when compressed variants exist.
      const unhashed = await fetch(`${base}/bundle.js`, {
        headers: { "accept-encoding": "identity" },
      });
      expect(unhashed.status).toBe(200);
      expect(unhashed.headers.get("cache-control")).toBe("no-cache");
      expect(unhashed.headers.get("vary")).toBe("Accept-Encoding");

      // Content-hashed chunks get 1-year immutable caching.
      const hashed = await fetch(`${base}/chunk-ABCD1234.js`, {
        headers: { "accept-encoding": "identity" },
      });
      expect(hashed.status).toBe(200);
      expect(hashed.headers.get("cache-control")).toContain("immutable");

      const br = await fetch(`${base}/bundle.js`, {
        headers: { "accept-encoding": "gzip, br" },
        decompress: false,
      });
      expect(br.status).toBe(200);
      expect(br.headers.get("content-encoding")).toBe("br");
      expect(br.headers.get("vary")).toBe("Accept-Encoding");
      expect(await br.text()).toBe("br-bytes");

      // br;q=0 must reject Brotli and fall back to gzip.
      const qZero = await fetch(`${base}/bundle.js`, {
        headers: { "accept-encoding": "br;q=0, gzip" },
        decompress: false,
      });
      expect(qZero.status).toBe(200);
      expect(qZero.headers.get("content-encoding")).toBe("gzip");
      expect(await qZero.text()).toBe("gz-bytes");

      const head = await fetch(`${base}/bundle.js`, {
        method: "HEAD",
        headers: { "accept-encoding": "identity" },
      });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      const post = await fetch(`${base}/`, { method: "POST" });
      expect(post.status).toBe(405);

      const trav = await fetch(`${base}/%2e%2e/package.json`);
      expect([400, 403, 404]).toContain(trav.status);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("KabiroSourceClient coalesces identical boot-burst reads and invalidates on write", async () => {
    const calls: string[] = [];
    const client = new KabiroSourceClient(
      new URL("https://editor.example.test/editor/"),
      async (url) => {
        const op = new URL(String(url)).pathname.split("/").pop() ?? "";
        calls.push(op);
        if (op === "context")
          return Response.json({ workspaceID: "ws-1", label: "Personal · App" });
        return Response.json({ ok: true, count: calls.length });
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

    // Any mutating write immediately invalidates cached reads for that workspace.
    await client.request("ws-1", "write", { path: "README.md", content: "hi" });
    await client.request("ws-1", "stat", { path: "" });
    expect(calls).toEqual(["stat", "context", "write", "stat"]);
  });
});
