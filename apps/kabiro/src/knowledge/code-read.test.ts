import { expect, test } from "bun:test";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";

test("readableCodePath admits READMEs, System Contract, containers and Astro routes while blocking private paths", () => {
  const allowed =
    "README docs/readme packages/app/Readme .kabiro/system.json Dockerfile deploy/Dockerfile.worker .devcontainer/Containerfile apps/web/src/pages/index.astro apps/web/src/pages/[...path].astro apps/web/src/pages/forms-preview/drafts/[version].astro apps/web/src/components/FormsDraftPreview.tsx".split(
      " ",
    );
  const blocked =
    "README.md.bak readme-private LICENSE notes .env .kabiro/README .kabiro/assignment.json .kabiro/cache/system.json .kabiro/system.json/private.json .kabiro/credentials.json .kabiro/Dockerfile .kabiro/private.astro nested/.kabiro/README nested/.kabiro/system.json nested/.kabiro/Dockerfile nested/.kabiro/index.astro node_modules/README node_modules/Dockerfile node_modules/routes/index.astro dist/README dist/index.astro secrets/README secrets/Dockerfile.private-key credentials/README apps/web/src/pages/credentials.astro apps/web/src/pages/private-key.astro ../README ../Dockerfile .kabiro/../system.json apps/web/src/pages/../index.astro /README /.kabiro/system.json /apps/web/src/pages/index.astro".split(
      " ",
    );
  expect(allowed.every(readableCodePath)).toBe(true);
  expect(blocked.some(readableCodePath)).toBe(false);
});

test("findReadableCodePaths ranks multi-target matches, includes large lockfiles, and stays bounded", () => {
  const find = findReadableCodePaths;
  const lock = [
    { path: "pnpm-lock.yaml", size: 415080 },
    { path: ".devcontainer/Dockerfile", size: 1415 },
  ];
  expect(find(lock, "pnpm-lock.yaml .devcontainer/Dockerfile")).toEqual({
    paths: ["pnpm-lock.yaml", ".devcontainer/Dockerfile"],
    truncated: false,
  });

  const paths =
    "README.md apps/forms-admin/README.md tools/workspace.mjs test/workspace.test.mjs .env.example credentials.json .kabiro/system.json".split(
      " ",
    );
  const multi = paths.map((path) => ({ path, size: 100 }));
  const matched = find(multi, "tools/workspace.mjs README workspace tests");
  expect(matched.paths[0]).toBe("tools/workspace.mjs");
  expect(matched.paths).toEqual(expect.arrayContaining(["README.md", "test/workspace.test.mjs"]));
  for (const p of [".env.example", "credentials.json", ".kabiro/system.json"])
    expect(matched.paths).not.toContain(p);
  expect(find(multi, "system.json")).toEqual({ paths: [".kabiro/system.json"], truncated: false });

  const many = Array.from({ length: 41 }, (_, i) => ({ path: `src/m-${i}.ts`, size: 100 }));
  expect(find(many, "")).toEqual({ paths: many.slice(0, 40).map((f) => f.path), truncated: true });
  const hidden = [
    { path: "src/credentials.ts", size: 100 },
    { path: "src/large.ts", size: maximumReadableCodeBytes + 1 },
    { path: "node_modules/private.ts", size: 100 },
  ];
  expect(find(hidden, "src private")).toEqual({ paths: [], truncated: false });
});

test("readCodePage paginates lines without clipping and rejects oversized single lines", () => {
  const astro = "---\nconst form = Astro.params.version;\n---\n<h1>{form}</h1>";
  expect(readCodePage(astro, { startLine: 1, lineCount: 80 })).toMatchObject({
    body: "1: ---\n2: const form = Astro.params.version;\n3: ---\n4: <h1>{form}</h1>",
    truncated: false,
  });
  const cfg = Array.from({ length: 205 }, (_, i) =>
    i === 180 ? "watch: { ignored: ['**/.pnpm-store/**'] }" : `cfg ${i + 1}`,
  ).join("\n");
  expect(readCodePage(cfg, { startLine: 1, lineCount: 80 })).toMatchObject({
    truncated: true,
    nextStartLine: 81,
    totalLines: 205,
  });
  expect(readCodePage(cfg, { startLine: 81, lineCount: 80 })).toMatchObject({
    truncated: true,
    nextStartLine: 161,
  });
  const tail = readCodePage(cfg, { startLine: 161, lineCount: 80 });
  expect(tail).toMatchObject({ truncated: false, nextStartLine: null, totalLines: 205 });
  expect(tail.body).toContain("181: watch: { ignored: ['**/.pnpm-store/**'] }");

  const dense = Array.from({ length: 160 }, (_, i) => `${i + 1}-${"x".repeat(300)}`).join("\n");
  const first = readCodePage(dense, { startLine: 1, lineCount: 160 });
  const lines = first.body.split("\n");
  expect(lines.every((l) => /x{300}$/.test(l))).toBe(true);
  expect(first.body.length).toBeLessThanOrEqual(16000);
  expect(first.nextStartLine).toBe(lines.length + 1);
  const next = readCodePage(dense, { startLine: lines.length + 1, lineCount: 160 });
  expect(next.body.split("\n")[0]).toBe(
    `${lines.length + 1}: ${lines.length + 1}-${"x".repeat(300)}`,
  );
  expect(() => readCodePage("x".repeat(16000), { startLine: 1, lineCount: 1 })).toThrow(
    "Code line 1 exceeds the readable page size",
  );
  expect(readCodePage("last line", { startLine: 2, lineCount: 80 })).toEqual({
    body: "",
    truncated: false,
    nextStartLine: null,
    totalLines: 1,
  });
});
