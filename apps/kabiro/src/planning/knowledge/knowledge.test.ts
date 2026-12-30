import { expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { forgeRepositoryBindingMatrix } from "../../../../../test/fixtures/forge-repository-binding";
import { createDocumentSync } from "../document-draft";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";
import {
  defaultExpandedKeys,
  pageSnapshot,
  readDraft,
  type WikiDocBase,
  type WikiDocValue,
} from "./draft";
import { kabiroForgeSource } from "./forge-source";
import { repositoryBrowserURL, repositoryLink } from "./source-link";
import { createHmac } from "node:crypto";
import { createWikiSourceUpdates, wikiHookSecret } from "./source-updates";

test.each([false, true])("Wiki close drains webhook reconcile (reject: %s)", async (reject) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const query = {
    from: () => query,
    where: async () => [{ url: "https://forge.test/owner/repo", branch: "main" }],
  };
  let calls = 0;
  const key = "a".repeat(32);
  const updates = createWikiSourceUpdates({
    database: { db: { select: () => query } } as never,
    forge: {} as never,
    receiverURL: "https://kabiro.test",
    signingKey: key,
    reconcile: async () => {
      calls++;
      entered.resolve();
      await release.promise;
      if (reject) throw new Error("reconcile failed");
    },
  });
  const body = JSON.stringify({
    ref: "refs/heads/main",
    after: "a".repeat(40),
    repository: { full_name: "owner/repo", default_branch: "main" },
  });
  const request = () =>
    new Request("https://kabiro.test/api/wiki/source-events/project", {
      method: "POST",
      body,
      headers: {
        "x-forgejo-event": "push",
        "x-forgejo-signature": createHmac("sha256", wikiHookSecret(key, "project"))
          .update(body)
          .digest("hex"),
      },
    });
  expect((await updates.receive(request(), "project")).status).toBe(202);
  await entered.promise;
  let settled = false;
  const close = updates.close().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  release.resolve();
  await close;
  expect((await updates.receive(request(), "project")).status).toBe(503);
  expect(calls).toBe(1);
});

const SHA = "a".repeat(40);

test.each(["success", "failure", "wiki-root"])(
  "repository document response cannot displace a navigated Wiki page on %s",
  async (outcome) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createKnowledgeState } from ${JSON.stringify(new URL("./state.ts", import.meta.url).pathname)};
    const gate = Promise.withResolvers(); const errors = []; let knowledge, navigate;
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("getRepositoryDocument")) return gate.promise;
      if (url.endsWith("getPlanningKnowledgePage")) return Response.json({ result: { id: JSON.parse(init.body).id, title: "Wiki B", body: "B" } });
      return Response.json({ result: { pages: [] } });
    };
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => {
      const [page, setPage] = createSignal("wiki-A"); navigate = setPage;
      knowledge = createKnowledgeState({ projectID: () => "project", pageID: page, canDevelop: () => true, mutate: run => run(), onError: e => errors.push(e) }); return end;
    }); flush(); await turn();
    const pending = knowledge.openDocument("README.md"); flush(); await turn();
    navigate(${outcome === "wiki-root" ? "undefined" : '"wiki-B"'}); flush(); await turn();
    ${outcome === "failure" ? 'gate.reject(new Error("stale doc failure"));' : 'gate.resolve(Response.json({ result: { path: "README.md", title: "Readme", body: "old repo doc" } }));'}
    assert.equal(await pending, false); await turn();
    assert.equal(knowledge.document(), undefined); assert.equal(knowledge.page()?.id, ${outcome === "wiki-root" ? "undefined" : '"wiki-B"'}); assert.deepEqual(errors, []); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test.each(["wiki-A", undefined])(
  "loaded repository document survives the intentional Wiki-root route handoff from %s",
  async (routeID) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createKnowledgeState } from ${JSON.stringify(new URL("./state.ts", import.meta.url).pathname)};
    let knowledge, navigate;
    globalThis.fetch = async (url, init) => Response.json({ result: url.endsWith("getRepositoryDocument") ? { path: "README.md", title: "Readme", body: "doc" } : url.endsWith("getPlanningKnowledgePage") ? { id: JSON.parse(init.body).id } : { pages: [] } });
    const turn = async () => { await new Promise(setImmediate); flush(); };
    const dispose = createRoot(end => {
      const [page, setPage] = createSignal(${JSON.stringify(routeID) ?? "undefined"}); navigate = setPage;
      knowledge = createKnowledgeState({ projectID: () => "project", pageID: page, canDevelop: () => true, mutate: run => run(), onError() {} }); return end;
    }); flush(); await turn();
    assert.equal(await knowledge.openDocument("README.md"), true); await turn();
    navigate(undefined); flush(); await turn(); assert.equal(knowledge.document()?.path, "README.md");
    navigate("wiki-B"); flush(); await turn(); assert.equal(knowledge.document(), undefined); assert.equal(knowledge.page()?.id, "wiki-B"); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test("drafts, code-read, and forge links", async () => {
  const stored = { base: { id: "page", version: 1 }, value: { title: "Guide", body: "Local." } };
  expect([
    readDraft("page", { getItem: () => "broken" }),
    readDraft("page", { getItem: () => JSON.stringify(stored) }),
    pageSnapshot({ id: "p", version: 2, title: "Guide", body: "# Guide\n\nB." }).value.body,
    defaultExpandedKeys([
      { id: "r", parentId: null },
      { id: "c", parentId: "r" },
    ]),
  ]).toEqual([undefined, stored, "B.", ["wiki", "r"]]);

  await createRoot(async (dispose) => {
    const [src, setSrc] = createSignal(
      pageSnapshot({ id: "page", version: 1, title: "Guide", body: "First." }),
    );
    const sync = createDocumentSync<WikiDocValue, WikiDocBase>({
      delayMs: 5000,
      key: () => "page",
      source: src,
      isEqual: (a, b) => a.title === b.title && a.body === b.body,
      isNewerBase: (n, c) => n.id === c.id && n.version > c.version,
      sameBase: (a, b) => a.id === b.id && a.version === b.version,
      save: async (_k, _v, b) => ({ ok: true, base: { id: b.id, version: b.version + 1 } }),
    });
    expect(sync.dirty()).toBe(false);
    sync.edit({ title: "Guide", body: "Edited." }, false);
    expect([sync.dirty(), sync.conflict()]).toEqual([true, false]);
    setSrc(pageSnapshot({ id: "page", version: 2, title: "Guide", body: "Remote." }));
    expect(sync.conflict()).toBe(true);
    dispose();
  });

  const ok =
    "README docs/readme .kabiro/system.json Dockerfile apps/web/src/pages/[...path].astro".split(
      " ",
    );
  const bad =
    "README.md.bak .env .kabiro/README .kabiro/credentials.json node_modules/README ../README /README".split(
      " ",
    );
  expect([ok.every(readableCodePath), bad.some(readableCodePath)]).toEqual([true, false]);
  const multi = "README.md tools/workspace.mjs credentials.json .kabiro/system.json"
    .split(" ")
    .map((path) => ({ path, size: 100 }));
  expect(findReadableCodePaths(multi, "tools/workspace.mjs workspace README").paths[0]).toBe(
    "tools/workspace.mjs",
  );
  expect(
    findReadableCodePaths([{ path: "src/big.ts", size: maximumReadableCodeBytes + 1 }], "src")
      .paths,
  ).toEqual([]);
  expect(
    readCodePage(Array.from({ length: 205 }, (_, i) => `cfg ${i + 1}`).join("\n"), {
      startLine: 1,
      lineCount: 80,
    }),
  ).toMatchObject({ truncated: true, nextStartLine: 81 });
  expect(() => readCodePage("x".repeat(16000), { startLine: 1, lineCount: 1 })).toThrow(
    "readable page size",
  );

  for (const { url, repository } of forgeRepositoryBindingMatrix().accepted)
    expect(kabiroForgeSource(url)).toEqual(repository);
  expect(() => kabiroForgeSource("ssh://git.test/a/b.git")).toThrow("Forgejo");
  const origins = {
    browser: "https://git.example.com",
    transport: "http://kabiro-forgejo.kabiro.svc:3000",
  };
  expect([
    repositoryBrowserURL("http://kabiro-forgejo.kabiro.svc:3000/kabiro/project.git", origins),
    repositoryLink("https://forge.example/team/app.git", SHA, "docs/A guide.md"),
  ]).toEqual([
    "https://git.example.com/kabiro/project.git",
    `https://forge.example/team/app/src/commit/${SHA}/docs/A%20guide.md`,
  ]);
});
