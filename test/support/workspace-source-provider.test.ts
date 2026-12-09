import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import composition from "../../deploy/theia-ide/browser-app/package.json";
// Exercise the extension compiled by its pinned TypeScript build. Theia's
// published const enums have no runtime exports for Bun's isolated transpiler.
import {
  KabiroSourceClient,
  type SourceChange,
  SourceResponseError,
  type SourceTransport,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-source-client";
import {
  KabiroWorkspaceFiles,
  workspaceResource,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-files";
import {
  requestedWorkspace,
  selectedWorkspaceLocation,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-location";
import { KabiroWorkspaceSearch } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-search";
import URI from "../../deploy/theia-ide/node_modules/@theia/core/lib/common/uri";
import { FileOperationError } from "../../deploy/theia-ide/node_modules/@theia/filesystem/lib/common/files";
import type { SearchInWorkspaceResult } from "../../deploy/theia-ide/node_modules/@theia/search-in-workspace/lib/common/search-in-workspace-interface";

test.each([401, 403, 404, 503])(
  "source watch closes rejected access %s without a native watcher-capacity warning",
  async (status) => {
    const original = globalThis.EventSource;
    let events: { onerror?: () => void; closed: boolean } | undefined;
    class OwnedEvents {
      onerror?: () => void;
      onmessage?: (event: { data: string }) => void;
      closed = false;
      constructor() {
        events = this;
      }
      close() {
        this.closed = true;
      }
    }
    Object.defineProperty(globalThis, "EventSource", { configurable: true, value: OwnedEvents });
    const states: Array<boolean | undefined> = [];
    let close: (() => void) | undefined;
    try {
      const client = new KabiroSourceClient(new URL("http://owned.invalid/editor/"), async () =>
        Response.json({ error: "Owned unavailable access" }, { status }),
      );
      close = client.watch(
        "workspace-a",
        () => {},
        (retrying) => states.push(retrying),
      );
      events?.onerror?.();
      await Bun.sleep(0);
      expect(states).toEqual(status === 503 ? [true] : [true, false]);
      expect(events?.closed).toBe(status !== 503);
    } finally {
      close?.();
      Object.defineProperty(globalThis, "EventSource", { configurable: true, value: original });
    }
  },
);

function closedSourceEvents(readyState = 2) {
  const original = globalThis.EventSource;
  const events: OwnedEvents[] = [];
  class OwnedEvents {
    static readonly CLOSED = 2;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    closed = false;
    readonly readyState = readyState;
    constructor(readonly url: URL) {
      events.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: OwnedEvents });
  return {
    events,
    restore() {
      Object.defineProperty(globalThis, "EventSource", { configurable: true, value: original });
    },
  };
}

test.each([200, 503])(
  "a browser-closed Source stream checks passive access without waking files after status %s",
  async (status) => {
    const owned = closedSourceEvents();
    const changed: SourceChange[] = [];
    const states: Array<boolean | undefined> = [];
    const requests: string[] = [];
    let close: (() => void) | undefined;
    try {
      const client = new KabiroSourceClient(
        new URL("http://owned.invalid/editor/"),
        async (url, init) => {
          requests.push(new URL(String(url)).pathname);
          expect(init?.method ?? "GET").toBe("GET");
          return Response.json(
            { workspaceID: "workspace-a", label: "Owned paused Workspace" },
            { status },
          );
        },
      );
      close = client.watch(
        "workspace-a",
        (event) => changed.push(event),
        (state) => states.push(state),
      );
      expect(owned.events).toHaveLength(1);
      owned.events[0]?.onerror?.();
      owned.events[0]?.onerror?.();
      await Bun.sleep(1_100);
      expect(owned.events).toHaveLength(2);
      expect(owned.events[0]?.closed).toBe(true);
      expect(owned.events[1]?.url.pathname).toBe(
        "/editor/__kabiro/workspaces/workspace-a/source/events",
      );
      expect(requests).toEqual(["/editor/__kabiro/workspaces/workspace-a/source/context"]);
      owned.events[0]?.onmessage?.({ data: JSON.stringify({ kind: "updated", path: "old.ts" }) });
      owned.events[1]?.onmessage?.({ data: JSON.stringify({ kind: "resync", path: "" }) });
      expect(changed).toEqual([{ kind: "resync", path: "" }]);
      expect(states).not.toContain(false);
    } finally {
      close?.();
      owned.restore();
    }
  },
);

test("native reconnect remains owned by the browser and disposal cancels a closed-stream retry", async () => {
  const owned = closedSourceEvents(0);
  let close: (() => void) | undefined;
  try {
    const client = new KabiroSourceClient(new URL("http://owned.invalid/editor/"), async () =>
      Response.json({ kind: "directory" }),
    );
    close = client.watch(
      "workspace-a",
      () => {},
      () => {},
    );
    owned.events[0]?.onerror?.();
    await Bun.sleep(1_100);
    expect(owned.events).toHaveLength(1);
    close();
    owned.restore();
    const closed = closedSourceEvents();
    try {
      const stopped = client.watch(
        "workspace-a",
        () => {},
        () => {},
      );
      closed.events[0]?.onerror?.();
      await Bun.sleep(0);
      stopped();
      closed.events[0]?.onerror?.();
      await Bun.sleep(1_100);
      expect(closed.events).toHaveLength(1);
    } finally {
      closed.restore();
    }
  } finally {
    close?.();
    owned.restore();
  }
});

test("disposal fences a late failed Source probe without publishing another status", async () => {
  const owned = closedSourceEvents();
  const pending = Promise.withResolvers<Response>();
  const states: Array<boolean | undefined> = [];
  let signal: AbortSignal | undefined;
  const client = new KabiroSourceClient(
    new URL("http://owned.invalid/editor/"),
    async (_url, init) => {
      signal = init?.signal ?? undefined;
      return pending.promise;
    },
  );
  const close = client.watch(
    "workspace-a",
    () => {},
    (state) => states.push(state),
  );
  try {
    owned.events[0]?.onerror?.();
    close();
    pending.resolve(Response.json({ error: "Owned revoked access" }, { status: 403 }));
    await Bun.sleep(0);
    expect(signal?.aborted).toBe(true);
    expect(states).toEqual([true]);
    expect(owned.events).toHaveLength(1);
  } finally {
    close();
    owned.restore();
  }
});

function sourceFixture() {
  const documents = new Map<string, string>();
  const writes: Array<{ workspaceID: string; body: Readonly<Record<string, unknown>> }> = [];
  const watchers = new Map<string, (event: SourceChange) => void>();
  const disconnects = new Map<string, () => void>();
  let subscriptions = 0;
  let closes = 0;
  const version = (content: string) => createHash("sha256").update(content).digest("hex");
  const file = (content: string) => ({
    kind: "file",
    size: Buffer.byteLength(content),
    mtime: 100,
    ctime: 100,
    content: Buffer.from(content).toString("base64"),
    version: version(content),
  });
  const transport: SourceTransport = {
    async request(workspaceID, operation, body) {
      const path = String(body["path"]);
      const key = `${workspaceID}/${path}`;
      if (operation === "write") {
        writes.push({ workspaceID, body });
        const current = documents.get(key);
        if (
          (current !== undefined && body["version"] !== version(current)) ||
          (current === undefined && body["version"] !== "")
        )
          throw new SourceResponseError(409);
        const saved = Buffer.from(String(body["content"]), "base64").toString();
        documents.set(key, saved);
        return file(saved);
      }
      if (!documents.has(key)) throw new SourceResponseError(404);
      return file(documents.get(key) ?? "");
    },
    watch(workspaceID, changed, disconnected) {
      subscriptions++;
      watchers.set(workspaceID, changed);
      disconnects.set(workspaceID, disconnected);
      return () => {
        closes++;
        watchers.delete(workspaceID);
        disconnects.delete(workspaceID);
      };
    },
  };
  return {
    documents,
    writes,
    watchers,
    disconnects,
    provider: new KabiroWorkspaceFiles(transport),
    subscriptions: () => subscriptions,
    closes: () => closes,
  };
}

describe("pinned Theia Workspace provider", () => {
  test("directory metadata is consumed once by Explorer and source changes invalidate it", async () => {
    const calls: string[] = [];
    let changed: ((event: SourceChange) => void) | undefined;
    let mtime = 100;
    const provider = new KabiroWorkspaceFiles({
      async request(_workspaceID, operation) {
        calls.push(operation);
        const metadata = { kind: "file", size: 4, mtime, ctime: 100 };
        return operation === "list" ? [{ name: "app.ts", ...metadata }] : metadata;
      },
      watch(_workspaceID, callback) {
        changed = callback;
        return () => {};
      },
    });
    const root = new URI("kabiro-workspace://workspace-a/");
    const file = root.resolve("app.ts");
    const watch = provider.watch(root, { recursive: true, excludes: [] });
    await provider.readdir(root);
    expect((await provider.stat(file)).mtime).toBe(100);
    expect(calls).toEqual(["list"]);
    await provider.stat(file);
    expect(calls).toEqual(["list", "stat"]);
    await provider.readdir(root);
    mtime = 200;
    changed?.({ path: "app.ts", kind: "updated" });
    expect((await provider.stat(file)).mtime).toBe(200);
    expect(calls.at(-1)).toBe("stat");
    watch.dispose();
    provider.dispose();
  });

  test("optional editor settings are answered from parent listings without a failed request", async () => {
    const calls: string[] = [];
    const metadata = { kind: "file", size: 4, mtime: 100, ctime: 100 };
    const directory = { ...metadata, kind: "directory" };
    const present = new Set<string>();
    const provider = new KabiroWorkspaceFiles({
      async request(_workspaceID, operation, body) {
        calls.push(`${operation}:${String(body["path"])}`);
        if (operation === "list" && body["path"] === "")
          return [
            { name: "app.ts", ...metadata },
            { name: ".vscode", ...directory },
          ];
        if (operation === "list" && body["path"] === ".vscode")
          return present.has("settings") ? [{ name: "settings.json", ...metadata }] : [];
        if (operation === "stat" || operation === "read")
          return { ...metadata, content: "", version: "a".repeat(64) };
        throw new SourceResponseError(404);
      },
      watch: () => () => {},
    });
    const root = new URI("kabiro-workspace://workspace-a/");
    for (const path of [".theia/settings.json", ".vscode/settings.json"]) {
      const error = await provider.stat(root.resolve(path)).catch((cause: unknown) => cause);
      expect(String((error as Error).message)).toBe("Source entry was not found");
      expect((error as { code?: string }).code).toBe("EntryNotFound");
      await expect(provider.readFile(root.resolve(path))).rejects.toThrow("not found");
    }
    expect(calls).toEqual(["list:", "list:.vscode"]);
    present.add("settings");
    provider.dispose();
    const fresh = new KabiroWorkspaceFiles({
      async request(_workspaceID, operation, body) {
        calls.push(`${operation}:${String(body["path"])}`);
        if (operation === "list" && body["path"] === "") return [{ name: ".vscode", ...directory }];
        if (operation === "list") return [{ name: "settings.json", ...metadata }];
        return { ...metadata, content: "", version: "a".repeat(64) };
      },
      watch: () => () => {},
    });
    calls.length = 0;
    await fresh.stat(root.resolve(".vscode/settings.json"));
    expect(calls).toEqual(["list:", "list:.vscode", "stat:.vscode/settings.json"]);
    await fresh.stat(root.resolve("app.ts"));
    expect(calls.at(-1)).toBe("stat:app.ts");
    fresh.dispose();
  });

  test("retains Workspace-qualified source identity through another Workspace read", async () => {
    const fixture = sourceFixture();
    const original = new URI("kabiro-workspace://workspace-a/app.ts");
    const alternate = new URI("kabiro-workspace://workspace-b/app.ts");
    fixture.documents.set("workspace-a/app.ts", "a");
    fixture.documents.set("workspace-b/app.ts", "b");
    expect(new TextDecoder().decode(await fixture.provider.readFile(original))).toBe("a");
    expect(new TextDecoder().decode(await fixture.provider.readFile(alternate))).toBe("b");
    await fixture.provider.writeFile(original, new TextEncoder().encode("dirty a"), {
      create: true,
      overwrite: true,
    });
    expect(fixture.writes[0]?.workspaceID).toBe("workspace-a");
    expect(fixture.documents.get("workspace-a/app.ts")).toBe("dirty a");
    expect(fixture.documents.get("workspace-b/app.ts")).toBe("b");
    fixture.provider.dispose();
  });

  test("metadata refresh cannot authorize a stale buffer save", async () => {
    const fixture = sourceFixture();
    const resource = new URI("kabiro-workspace://workspace-a/app.ts");
    fixture.documents.set("workspace-a/app.ts", "original");
    await fixture.provider.readFile(resource);
    fixture.documents.set("workspace-a/app.ts", "runtime edit");
    await fixture.provider.stat(resource);
    try {
      await fixture.provider.writeFile(resource, new TextEncoder().encode("dirty human edit"), {
        create: true,
        overwrite: true,
      });
      throw new Error("stale save succeeded");
    } catch (error) {
      expect(error).toBeInstanceOf(FileOperationError);
      expect((error as FileOperationError).fileOperationResult).toBe(3); // Theia 1.76 FILE_MODIFIED_SINCE.
    }
    expect(fixture.documents.get("workspace-a/app.ts")).toBe("runtime edit");
    fixture.provider.dispose();
  });

  test("shares one event stream per Workspace and retains subscriptions until last dispose", () => {
    const fixture = sourceFixture();
    const changes: string[] = [];
    fixture.provider.onDidChangeFile((events) =>
      changes.push(...events.map((event) => event.resource.toString())),
    );
    const options = { recursive: true, excludes: [] };
    const first = fixture.provider.watch(new URI("kabiro-workspace://workspace-a/"), options);
    const second = fixture.provider.watch(new URI("kabiro-workspace://workspace-a/src"), options);
    const alternate = fixture.provider.watch(new URI("kabiro-workspace://workspace-b/"), options);
    expect(fixture.subscriptions()).toBe(2);
    fixture.watchers.get("workspace-a")?.({ kind: "updated", path: "app.ts" });
    expect(changes).toEqual(["kabiro-workspace://workspace-a/app.ts"]);
    first.dispose();
    first.dispose();
    expect(fixture.closes()).toBe(0);
    second.dispose();
    expect(fixture.closes()).toBe(1);
    alternate.dispose();
    expect(fixture.closes()).toBe(2);
    fixture.provider.dispose();
  });

  test("rejects cross-Workspace moves and protected source paths before dispatch", async () => {
    const fixture = sourceFixture();
    for (const identity of [
      "file:///etc/passwd",
      "kabiro-workspace://workspace-a/.git/config",
      "kabiro-workspace://workspace-a/a/../b",
      "kabiro-workspace://workspace-a/app.ts?other=1",
    ]) {
      expect(() => workspaceResource(new URI(identity))).toThrow();
    }
    await expect(
      fixture.provider.rename(
        new URI("kabiro-workspace://workspace-a/app.ts"),
        new URI("kabiro-workspace://workspace-b/app.ts"),
        { overwrite: false },
      ),
    ).rejects.toThrow();
    expect(fixture.writes).toHaveLength(0);
    fixture.provider.dispose();
  });

  test("reconnect reconciliation refreshes observed files without resetting their save versions", async () => {
    const fixture = sourceFixture();
    const resource = new URI("kabiro-workspace://workspace-a/app.ts");
    fixture.documents.set("workspace-a/app.ts", "original");
    await fixture.provider.readFile(resource);
    const changed: string[] = [];
    let errors = 0;
    const connections: ReadonlyMap<string, boolean>[] = [];
    fixture.provider.onWatchConnectionChanged((value) => connections.push(value));
    fixture.provider.onDidChangeFile((events) =>
      changed.push(...events.map((event) => event.resource.toString())),
    );
    fixture.provider.onFileWatchError(() => errors++);
    const watcher = fixture.provider.watch(new URI("kabiro-workspace://workspace-a/"), {
      recursive: true,
      excludes: [],
    });
    fixture.disconnects.get("workspace-a")?.();
    expect(errors).toBe(0);
    expect(connections.at(-1)?.get("workspace-a")).toBe(true);
    fixture.documents.set("workspace-a/app.ts", "runtime edit");
    fixture.watchers.get("workspace-a")?.({ kind: "resync", path: "" });
    expect(connections.at(-1)?.size).toBe(0);
    expect(changed).toEqual(["kabiro-workspace://workspace-a/", resource.toString()]);
    expect(errors).toBe(0);
    await expect(
      fixture.provider.writeFile(resource, new TextEncoder().encode("dirty human edit"), {
        create: true,
        overwrite: true,
      }),
    ).rejects.toBeInstanceOf(FileOperationError);
    expect(fixture.documents.get("workspace-a/app.ts")).toBe("runtime edit");
    watcher.dispose();
    fixture.provider.dispose();
  });
});

describe("workspace source location and search", () => {
  test("Workspace switching restores the selected identity instead of the original query", () => {
    const selected = selectedWorkspaceLocation(
      "https://kabiro.example/ide/?workspace=workspace-a",
      new URI("kabiro-workspace://workspace-b/"),
    );
    expect(requestedWorkspace(selected)).toBe("workspace-b");
    expect(new URL(selected).searchParams.get("workspace")).toBe("workspace-b");
    expect(new URL(selected).pathname).toBe("/ide/");
    expect(
      requestedWorkspace(
        "https://kabiro.example/ide/?workspace=workspace-a#kabiro-workspace://workspace-b/",
      ),
    ).toBe("workspace-b");
    expect(() =>
      selectedWorkspaceLocation(selected, new URI("kabiro-workspace://workspace-a/app.ts")),
    ).toThrow();
  });

  test("composition disables upstream symlink-following default and the adapter rejects overrides", async () => {
    expect(composition.theia.frontend.config.preferences["search.followSymlinks"]).toBe(false);
    const search = new KabiroWorkspaceSearch(
      {
        async request() {
          throw new Error("Unsupported search must never dispatch");
        },
        watch() {
          throw new Error("Search must not watch");
        },
      },
      undefined,
    );
    await expect(
      search.search("TODO", ["kabiro-workspace://workspace-a/"], { followSymlinks: true }),
    ).rejects.toThrow("symlink search");
    search.dispose();
  });

  test("pinned Theia search routes to canonical source and preserves result Workspace identity", async () => {
    const requests: string[] = [];
    const results: SearchInWorkspaceResult[] = [];
    const complete = Promise.withResolvers<string | undefined>();
    const transport: SourceTransport = {
      async request(workspaceID, operation, body) {
        requests.push(`${workspaceID}:${operation}:${JSON.stringify(body)}`);
        return {
          results: [
            {
              path: "src/app.ts",
              matches: [{ line: 2, character: 8, length: 4, lineText: "😀 café TODO" }],
            },
          ],
          truncated: false,
        };
      },
      watch() {
        throw new Error("Search must not start a watch");
      },
    };
    const search = new KabiroWorkspaceSearch(transport, {
      onResult(_id, result) {
        results.push(result);
      },
      onDone(_id, error) {
        complete.resolve(error);
      },
    });
    const id = await search.search("TODO", ["kabiro-workspace://workspace-a/"], {
      matchWholeWord: true,
    });
    expect(id).toBeGreaterThan(0);
    expect(await complete.promise).toBeUndefined();
    expect(requests[0]).toContain("workspace-a:search:");
    expect(requests[0]).toContain('"wholeWord":true');
    expect(results[0]?.fileUri).toBe("kabiro-workspace://workspace-a/src/app.ts");
    expect(results[0]?.root).toBe("kabiro-workspace://workspace-a/");
    search.dispose();
  });

  test("cancel before dispatch never searches or publishes another Workspace", async () => {
    let requests = 0;
    let callbacks = 0;
    const search = new KabiroWorkspaceSearch(
      {
        async request() {
          requests++;
          throw new Error("must not dispatch");
        },
        watch() {
          throw new Error("must not watch");
        },
      },
      {
        onResult() {
          callbacks++;
        },
        onDone() {
          callbacks++;
        },
      },
    );
    const id = await search.search("TODO", ["kabiro-workspace://workspace-a/"]);
    await search.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests).toBe(0);
    expect(callbacks).toBe(0);
    await expect(search.search("TODO", ["file:///workspace/project"])).rejects.toThrow();
    search.dispose();
  });

  test("truncated source search is visibly incomplete rather than an exhaustive result", async () => {
    const complete = Promise.withResolvers<string | undefined>();
    const search = new KabiroWorkspaceSearch(
      {
        async request() {
          return { results: [], truncated: true };
        },
        watch() {
          throw new Error("must not watch");
        },
      },
      {
        onResult() {},
        onDone(_id, error) {
          complete.resolve(error);
        },
      },
    );
    await search.search("TODO", ["kabiro-workspace://workspace-a/"]);
    expect(await complete.promise).toContain("Narrow the query");
    search.dispose();
  });
});
