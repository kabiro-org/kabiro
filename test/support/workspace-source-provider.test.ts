import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import composition from "../../deploy/theia-ide/browser-app/package.json";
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

function stubSourceEvents(readyState = 2) {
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
    restore: () =>
      Object.defineProperty(globalThis, "EventSource", { configurable: true, value: original }),
  };
}

test.each([401, 403, 404, 503])(
  "source watch closes rejected access %s and retries only transient 503",
  async (status) => {
    const owned = stubSourceEvents(0);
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
      owned.events[0]?.onerror?.();
      await Bun.sleep(0);
      expect(states).toEqual(status === 503 ? [true] : [true, false]);
      expect(owned.events[0]?.closed).toBe(status !== 503);
    } finally {
      close?.();
      owned.restore();
    }
  },
);

test("browser-closed Source stream probes passive context, replaces closed stream, and fences disposal", async () => {
  const owned = stubSourceEvents();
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
        return Response.json({ workspaceID: "workspace-a", label: "Owned paused Workspace" });
      },
    );
    close = client.watch(
      "workspace-a",
      (e) => changed.push(e),
      (s) => states.push(s),
    );
    owned.events[0]?.onerror?.();
    owned.events[0]?.onerror?.();
    await Bun.sleep(1_050);
    expect(owned.events).toHaveLength(2);
    expect(owned.events[0]?.closed).toBe(true);
    expect(requests).toEqual(["/editor/__kabiro/workspaces/workspace-a/source/context"]);
    owned.events[0]?.onmessage?.({ data: JSON.stringify({ kind: "updated", path: "old.ts" }) });
    owned.events[1]?.onmessage?.({ data: JSON.stringify({ kind: "resync", path: "" }) });
    expect(changed).toEqual([{ kind: "resync", path: "" }]);
    expect(states).not.toContain(false);
  } finally {
    close?.();
    owned.restore();
  }

  // Disposal aborts an in-flight probe and prevents publishing late rejection state.
  const fenced = stubSourceEvents();
  const pending = Promise.withResolvers<Response>();
  const lateStates: Array<boolean | undefined> = [];
  let signal: AbortSignal | undefined;
  const client = new KabiroSourceClient(
    new URL("http://owned.invalid/editor/"),
    async (_url, init) => {
      signal = init?.signal ?? undefined;
      return pending.promise;
    },
  );
  const stop = client.watch(
    "workspace-a",
    () => {},
    (s) => lateStates.push(s),
  );
  try {
    fenced.events[0]?.onerror?.();
    stop();
    pending.resolve(Response.json({ error: "Owned revoked access" }, { status: 403 }));
    await Bun.sleep(0);
    expect(signal?.aborted).toBe(true);
    expect(lateStates).toEqual([true]);
    expect(fenced.events).toHaveLength(1);
  } finally {
    stop();
    fenced.restore();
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
      const key = `${workspaceID}/${String(body["path"])}`;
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
      async request(_ws, op) {
        calls.push(op);
        const meta = { kind: "file", size: 4, mtime, ctime: 100 };
        return op === "list" ? [{ name: "app.ts", ...meta }] : meta;
      },
      watch(_ws, cb) {
        changed = cb;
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

  test("optional editor settings are answered from parent listings without failed requests", async () => {
    const calls: string[] = [];
    const meta = { kind: "file", size: 4, mtime: 100, ctime: 100 };
    const dir = { ...meta, kind: "directory" };
    let present = false;
    const makeProvider = () =>
      new KabiroWorkspaceFiles({
        async request(_ws, op, body) {
          calls.push(`${op}:${String(body["path"])}`);
          if (op === "list" && body["path"] === "")
            return [
              { name: "app.ts", ...meta },
              { name: ".vscode", ...dir },
            ];
          if (op === "list" && body["path"] === ".vscode")
            return present ? [{ name: "settings.json", ...meta }] : [];
          if (op === "stat" || op === "read")
            return { ...meta, content: "", version: "a".repeat(64) };
          throw new SourceResponseError(404);
        },
        watch: () => () => {},
      });
    const root = new URI("kabiro-workspace://workspace-a/");
    const provider = makeProvider();
    for (const path of [".theia/settings.json", ".vscode/settings.json"]) {
      const error = await provider.stat(root.resolve(path)).catch((cause: unknown) => cause);
      expect((error as { code?: string }).code).toBe("EntryNotFound");
      await expect(provider.readFile(root.resolve(path))).rejects.toThrow("not found");
    }
    expect(calls).toEqual(["list:", "list:.vscode"]);
    provider.dispose();

    present = true;
    calls.length = 0;
    const fresh = makeProvider();
    await fresh.stat(root.resolve(".vscode/settings.json"));
    expect(calls).toEqual(["list:", "list:.vscode", "stat:.vscode/settings.json"]);
    await fresh.stat(root.resolve("app.ts"));
    expect(calls.at(-1)).toBe("stat:app.ts");
    fresh.dispose();
  });

  test("retains Workspace-qualified source identity and rejects stale buffer saves", async () => {
    const fixture = sourceFixture();
    const a = new URI("kabiro-workspace://workspace-a/app.ts");
    const b = new URI("kabiro-workspace://workspace-b/app.ts");
    fixture.documents.set("workspace-a/app.ts", "a");
    fixture.documents.set("workspace-b/app.ts", "b");
    expect(new TextDecoder().decode(await fixture.provider.readFile(a))).toBe("a");
    expect(new TextDecoder().decode(await fixture.provider.readFile(b))).toBe("b");
    await fixture.provider.writeFile(a, new TextEncoder().encode("dirty a"), {
      create: true,
      overwrite: true,
    });
    expect(fixture.writes[0]?.workspaceID).toBe("workspace-a");
    expect(fixture.documents.get("workspace-b/app.ts")).toBe("b");

    // External edit invalidates saved version even after stat().
    fixture.documents.set("workspace-a/app.ts", "runtime edit");
    await fixture.provider.stat(a);
    const err = await fixture.provider
      .writeFile(a, new TextEncoder().encode("stale edit"), { create: true, overwrite: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FileOperationError);
    expect((err as FileOperationError).fileOperationResult).toBe(3);
    expect(fixture.documents.get("workspace-a/app.ts")).toBe("runtime edit");
    fixture.provider.dispose();
  });

  test("shares one event stream per Workspace, reconciles reconnect, and rejects invalid paths", async () => {
    const fixture = sourceFixture();
    const resource = new URI("kabiro-workspace://workspace-a/app.ts");
    fixture.documents.set("workspace-a/app.ts", "original");
    await fixture.provider.readFile(resource);

    const changed: string[] = [];
    const connections: ReadonlyMap<string, boolean>[] = [];
    let errors = 0;
    fixture.provider.onWatchConnectionChanged((v) => connections.push(v));
    fixture.provider.onDidChangeFile((evs) =>
      changed.push(...evs.map((e) => e.resource.toString())),
    );
    fixture.provider.onFileWatchError(() => errors++);

    const opts = { recursive: true, excludes: [] };
    const first = fixture.provider.watch(new URI("kabiro-workspace://workspace-a/"), opts);
    const second = fixture.provider.watch(new URI("kabiro-workspace://workspace-a/src"), opts);
    const alternate = fixture.provider.watch(new URI("kabiro-workspace://workspace-b/"), opts);
    expect(fixture.subscriptions()).toBe(2);

    fixture.disconnects.get("workspace-a")?.();
    expect(connections.at(-1)?.get("workspace-a")).toBe(true);
    fixture.documents.set("workspace-a/app.ts", "runtime edit");
    fixture.watchers.get("workspace-a")?.({ kind: "resync", path: "" });
    expect(connections.at(-1)?.size).toBe(0);
    expect(changed).toEqual(["kabiro-workspace://workspace-a/", resource.toString()]);
    expect(errors).toBe(0);
    await expect(
      fixture.provider.writeFile(resource, new TextEncoder().encode("dirty"), {
        create: true,
        overwrite: true,
      }),
    ).rejects.toBeInstanceOf(FileOperationError);

    first.dispose();
    first.dispose();
    expect(fixture.closes()).toBe(0);
    second.dispose();
    alternate.dispose();
    expect(fixture.closes()).toBe(2);

    for (const bad of [
      "file:///etc/passwd",
      "kabiro-workspace://workspace-a/.git/config",
      "kabiro-workspace://workspace-a/a/../b",
      "kabiro-workspace://workspace-a/app.ts?other=1",
    ])
      expect(() => workspaceResource(new URI(bad))).toThrow();
    await expect(
      fixture.provider.rename(resource, new URI("kabiro-workspace://workspace-b/app.ts"), {
        overwrite: false,
      }),
    ).rejects.toThrow();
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
    expect(
      requestedWorkspace(
        "https://kabiro.example/ide/?workspace=workspace-a#kabiro-workspace://workspace-b/",
      ),
    ).toBe("workspace-b");
    expect(() =>
      selectedWorkspaceLocation(selected, new URI("kabiro-workspace://workspace-a/app.ts")),
    ).toThrow();
  });

  test("composition disables symlink search, routes canonical results, supports cancel, and reports truncation", async () => {
    expect(composition.theia.frontend.config.preferences["search.followSymlinks"]).toBe(false);
    const noWatch = () => {
      throw new Error("Search must not watch");
    };

    const requests: string[] = [];
    const results: SearchInWorkspaceResult[] = [];
    const done = Promise.withResolvers<string | undefined>();
    const search = new KabiroWorkspaceSearch(
      {
        async request(ws, op, body) {
          requests.push(`${ws}:${op}:${JSON.stringify(body)}`);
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
        watch: noWatch,
      },
      {
        onResult: (_id, r) => results.push(r),
        onDone: (_id, err) => done.resolve(err),
      },
    );
    await expect(
      search.search("TODO", ["kabiro-workspace://workspace-a/"], { followSymlinks: true }),
    ).rejects.toThrow("symlink search");
    const id = await search.search("TODO", ["kabiro-workspace://workspace-a/"], {
      matchWholeWord: true,
    });
    expect(id).toBeGreaterThan(0);
    expect(await done.promise).toBeUndefined();
    expect(requests[0]).toContain("workspace-a:search:");
    expect(requests[0]).toContain('"wholeWord":true');
    expect(results[0]).toMatchObject({
      fileUri: "kabiro-workspace://workspace-a/src/app.ts",
      root: "kabiro-workspace://workspace-a/",
    });
    search.dispose();

    // Cancel before dispatch + non-workspace URI rejection.
    let dispatched = 0;
    const cancellable = new KabiroWorkspaceSearch(
      {
        async request() {
          dispatched++;
          throw new Error("must not dispatch");
        },
        watch: noWatch,
      },
      {
        onResult() {
          dispatched++;
        },
        onDone() {
          dispatched++;
        },
      },
    );
    const cid = await cancellable.search("TODO", ["kabiro-workspace://workspace-a/"]);
    await cancellable.cancel(cid);
    await Bun.sleep(5);
    expect(dispatched).toBe(0);
    await expect(cancellable.search("TODO", ["file:///workspace/project"])).rejects.toThrow();
    cancellable.dispose();

    // Truncated search surfaces warning.
    const truncDone = Promise.withResolvers<string | undefined>();
    const truncated = new KabiroWorkspaceSearch(
      {
        async request() {
          return { results: [], truncated: true };
        },
        watch: noWatch,
      },
      { onResult() {}, onDone: (_id, err) => truncDone.resolve(err) },
    );
    await truncated.search("TODO", ["kabiro-workspace://workspace-a/"]);
    expect(await truncDone.promise).toContain("Narrow the query");
    truncated.dispose();
  });
});
