import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import composition from "../browser-app/package.json";
import {
  KabiroSourceClient,
  type SourceChange,
  SourceResponseError,
  type SourceTransport,
} from "../kabiro-ide-extension/lib/browser/kabiro-source-client";
import {
  KabiroWorkspaceFiles,
  workspaceResource,
} from "../kabiro-ide-extension/lib/browser/kabiro-workspace-files";
import { KabiroWorkspaceSearch } from "../kabiro-ide-extension/lib/browser/kabiro-workspace-search";
import URI from "../node_modules/@theia/core/lib/common/uri";
import { FileOperationError } from "../node_modules/@theia/filesystem/lib/common/files";
import type { SearchInWorkspaceResult } from "../node_modules/@theia/search-in-workspace/lib/common/search-in-workspace-interface";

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
const { requestedWorkspace, selectedWorkspaceLocation } = await import(
  "../kabiro-ide-extension/lib/browser/kabiro-workspace-integration"
);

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
        (r) => states.push(r),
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
  const [changed, states, requests]: [SourceChange[], Array<boolean | undefined>, string[]] = [
    [],
    [],
    [],
  ];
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

  const fenced = stubSourceEvents();
  const pending = Promise.withResolvers<Response>();
  const lateStates: Array<boolean | undefined> = [];
  let signal: AbortSignal | undefined;
  const stop = new KabiroSourceClient(new URL("http://owned.invalid/editor/"), async (_u, init) => {
    signal = init?.signal ?? undefined;
    return pending.promise;
  }).watch(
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
  let [subscriptions, closes] = [0, 0];
  const version = (c: string) => createHash("sha256").update(c).digest("hex");
  const file = (c: string) => ({
    kind: "file",
    size: Buffer.byteLength(c),
    mtime: 100,
    ctime: 100,
    content: Buffer.from(c).toString("base64"),
    version: version(c),
  });
  const transport: SourceTransport = {
    async request(workspaceID, _op, body) {
      const key = `${workspaceID}/${String(body["path"])}`;
      if (!documents.has(key)) throw new SourceResponseError(404);
      const { content: _omitted, ...meta } = file(documents.get(key) ?? "");
      return meta;
    },
    async readRaw(workspaceID, path) {
      const key = `${workspaceID}/${path}`;
      if (!documents.has(key)) throw new SourceResponseError(404);
      const text = documents.get(key) ?? "";
      return { content: new TextEncoder().encode(text), version: version(text) };
    },
    async writeRaw(workspaceID, path, content, observed) {
      writes.push({ workspaceID, body: { path, version: observed } });
      const key = `${workspaceID}/${path}`;
      const cur = documents.get(key);
      if (
        (cur !== undefined && observed !== version(cur)) ||
        (cur === undefined && observed !== "")
      )
        throw new SourceResponseError(409);
      const saved = new TextDecoder().decode(content);
      documents.set(key, saved);
      return { version: version(saved) };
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
  test("directory metadata is consumed once, invalidated on change, and 404 maps to EntryNotFound", async () => {
    const calls: string[] = [];
    let changed: ((event: SourceChange) => void) | undefined;
    let mtime = 100;
    const unusedRaw = {
      readRaw: async () => {
        throw new Error("unused");
      },
      writeRaw: async () => {
        throw new Error("unused");
      },
    };
    const provider = new KabiroWorkspaceFiles({
      ...unusedRaw,
      async request(_ws, op, body) {
        calls.push(`${op}:${String(body["path"])}`);
        if (String(body["path"]) === ".vscode/settings.json") throw new SourceResponseError(404);
        const meta = { kind: "file", size: 4, mtime, ctime: 100 };
        return op === "list" ? [{ name: "app.ts", ...meta }] : meta;
      },
      watch: (_ws, cb) => {
        changed = cb;
        return () => {};
      },
    });
    const root = new URI("kabiro-workspace://workspace-a/");
    const file = root.resolve("app.ts");
    const watch = provider.watch(root, { recursive: true, excludes: [] });
    await provider.readdir(root);
    expect((await provider.stat(file)).mtime).toBe(100);
    expect(calls).toEqual(["list:"]);
    await provider.stat(file);
    expect(calls).toEqual(["list:", "stat:app.ts"]);
    await provider.readdir(root);
    mtime = 200;
    changed?.({ path: "app.ts", kind: "updated" });
    expect((await provider.stat(file)).mtime).toBe(200);
    const err = await provider.stat(root.resolve(".vscode/settings.json")).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("EntryNotFound");
    expect(calls.at(-1)).toBe("stat:.vscode/settings.json");
    watch.dispose();
    provider.dispose();
  });

  test("retains Workspace identity, rejects stale saves, shares watch streams, and blocks invalid paths", async () => {
    const fx = sourceFixture();
    const a = new URI("kabiro-workspace://workspace-a/app.ts");
    const b = new URI("kabiro-workspace://workspace-b/app.ts");
    fx.documents.set("workspace-a/app.ts", "a");
    fx.documents.set("workspace-b/app.ts", "b");
    expect(new TextDecoder().decode(await fx.provider.readFile(a))).toBe("a");
    expect(new TextDecoder().decode(await fx.provider.readFile(b))).toBe("b");
    await fx.provider.writeFile(a, new TextEncoder().encode("dirty a"), {
      create: true,
      overwrite: true,
    });
    expect(fx.writes[0]?.workspaceID).toBe("workspace-a");
    expect(fx.documents.get("workspace-b/app.ts")).toBe("b");

    fx.documents.set("workspace-a/app.ts", "runtime edit");
    await fx.provider.stat(a);
    const staleErr = await fx.provider
      .writeFile(a, new TextEncoder().encode("stale edit"), { create: true, overwrite: true })
      .catch((e: unknown) => e);
    expect(staleErr).toBeInstanceOf(FileOperationError);
    expect((staleErr as FileOperationError).fileOperationResult).toBe(3);
    expect(fx.documents.get("workspace-a/app.ts")).toBe("runtime edit");

    const changed: string[] = [];
    const connections: ReadonlyMap<string, boolean>[] = [];
    let errors = 0;
    fx.provider.onWatchConnectionChanged((v) => connections.push(v));
    fx.provider.onDidChangeFile((evs) => changed.push(...evs.map((e) => e.resource.toString())));
    fx.provider.onFileWatchError(() => errors++);
    const opts = { recursive: true, excludes: [] };
    const first = fx.provider.watch(new URI("kabiro-workspace://workspace-a/"), opts);
    const second = fx.provider.watch(new URI("kabiro-workspace://workspace-a/src"), opts);
    const alt = fx.provider.watch(new URI("kabiro-workspace://workspace-b/"), opts);
    expect(fx.subscriptions()).toBe(2);
    fx.disconnects.get("workspace-a")?.();
    expect(connections.at(-1)?.get("workspace-a")).toBe(true);
    fx.watchers.get("workspace-a")?.({ kind: "resync", path: "" });
    expect(connections.at(-1)?.size).toBe(0);
    expect(changed).toEqual(["kabiro-workspace://workspace-a/", a.toString()]);
    expect(errors).toBe(0);
    first.dispose();
    first.dispose();
    expect(fx.closes()).toBe(0);
    second.dispose();
    alt.dispose();
    expect(fx.closes()).toBe(2);

    for (const bad of [
      "file:///etc/passwd",
      "kabiro-workspace://workspace-a/.git/config",
      "kabiro-workspace://workspace-a/a/../b",
      "kabiro-workspace://workspace-a/app.ts?other=1",
    ])
      expect(() => workspaceResource(new URI(bad))).toThrow();
    await expect(fx.provider.rename(a, b, { overwrite: false })).rejects.toThrow();
    const rawClient = new KabiroSourceClient(
      new URL("http://owned.invalid/editor/"),
      async (input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("x-kabiro-source-raw")).toBe("1");
        expect(headers.get("x-kabiro-source-path")).toBe("assets%2Fhero.png");
        if (String(input).endsWith("/write")) {
          expect(init?.body instanceof Uint8Array ? init.body.byteLength : -1).toBe(3 << 20);
          return Response.json({ version: "v-hero" });
        }
        return new Response(new Uint8Array(3 << 20), {
          headers: { "x-kabiro-source-version": "v-hero" },
        });
      },
    );
    const rawProvider = new KabiroWorkspaceFiles(rawClient);
    const hero = new URI("kabiro-workspace://workspace-a/assets/hero.png");
    await rawProvider.writeFile(hero, new Uint8Array(3 << 20), { create: true, overwrite: true });
    expect((await rawProvider.readFile(hero)).byteLength).toBe(3 << 20);
    rawProvider.dispose();
    fx.provider.dispose();
  });

  test("raw file LRU uses 304 Not Modified, serves watcher-synced reads at 0 RTT, and invalidates per path", async () => {
    const owned = stubSourceEvents(1);
    const requests: Array<{ path: string; inm: string | null }> = [];
    const versions = new Map([
      ["a.ts", { v: "v1", body: "alpha-1" }],
      ["b.ts", { v: "v1", body: "beta-1" }],
    ]);
    const client = new KabiroSourceClient(
      new URL("http://owned.invalid/editor/"),
      async (_input, init) => {
        const h = new Headers(init?.headers);
        const p = decodeURIComponent(h.get("x-kabiro-source-path") ?? "");
        const inm = h.get("if-none-match");
        requests.push({ path: p, inm });
        const cur = versions.get(p);
        if (!cur) return Response.json({ error: "not found" }, { status: 404 });
        if (inm === `"${cur.v}"`) return new Response(null, { status: 304 });
        return new Response(cur.body, { headers: { "x-kabiro-source-version": cur.v } });
      },
    );
    let stop: (() => void) | undefined;
    try {
      // Without watcher: first read is 200, subsequent read after coalesce window sends If-None-Match -> 304.
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "a.ts")).content)).toBe(
        "alpha-1",
      );
      client.cache.invalidate("workspace-a");
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "a.ts")).content)).toBe(
        "alpha-1",
      );
      expect(requests).toEqual([
        { path: "a.ts", inm: null },
        { path: "a.ts", inm: '"v1"' },
      ]);

      // Start watcher & receive initial resync -> synced workspace serves cached files at 0 RTT.
      stop = client.watch(
        "workspace-a",
        () => {},
        () => {},
      );
      owned.events[0]?.onmessage?.({ data: JSON.stringify({ kind: "resync", path: "" }) });
      // After resync, entry is marked stale once -> conditional 304 revalidates and marks fresh.
      await client.readRaw("workspace-a", "a.ts");
      await client.readRaw("workspace-a", "b.ts");
      const countBeforeHit = requests.length;
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "a.ts")).content)).toBe(
        "alpha-1",
      );
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "b.ts")).content)).toBe(
        "beta-1",
      );
      expect(requests.length).toBe(countBeforeHit);

      // Targeted update invalidates only a.ts; b.ts remains a 0-RTT cache hit.
      versions.set("a.ts", { v: "v2", body: "alpha-2" });
      owned.events[0]?.onmessage?.({ data: JSON.stringify({ kind: "updated", path: "a.ts" }) });
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "b.ts")).content)).toBe(
        "beta-1",
      );
      expect(requests.length).toBe(countBeforeHit);
      expect(new TextDecoder().decode((await client.readRaw("workspace-a", "a.ts")).content)).toBe(
        "alpha-2",
      );
      expect(requests.at(-1)).toEqual({ path: "a.ts", inm: null });
    } finally {
      stop?.();
      owned.restore();
    }
  });
});

describe("workspace source location and search", () => {
  test("Workspace switching, search routing, cancellation, and truncation", async () => {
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

    expect(composition.theia.frontend.config.preferences["search.followSymlinks"]).toBe(false);
    const noWatch = () => {
      throw new Error("Search must not watch");
    };
    const noRaw = {
      readRaw: async () => {
        throw new Error("unused");
      },
      writeRaw: async () => {
        throw new Error("unused");
      },
    };
    const [requests, results]: [string[], SearchInWorkspaceResult[]] = [[], []];
    const done = Promise.withResolvers<string | undefined>();
    const search = new KabiroWorkspaceSearch(
      {
        ...noRaw,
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
      { onResult: (_id, r) => results.push(r), onDone: (_id, err) => done.resolve(err) },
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

    let dispatched = 0;
    const cancellable = new KabiroWorkspaceSearch(
      {
        ...noRaw,
        async request() {
          dispatched++;
          throw new Error("must not dispatch");
        },
        watch: noWatch,
      },
      { onResult: () => void dispatched++, onDone: () => void dispatched++ },
    );
    const cid = await cancellable.search("TODO", ["kabiro-workspace://workspace-a/"]);
    await cancellable.cancel(cid);
    await Bun.sleep(5);
    expect(dispatched).toBe(0);
    await expect(cancellable.search("TODO", ["file:///workspace/project"])).rejects.toThrow();
    cancellable.dispose();

    const truncDone = Promise.withResolvers<string | undefined>();
    const truncated = new KabiroWorkspaceSearch(
      {
        ...noRaw,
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
