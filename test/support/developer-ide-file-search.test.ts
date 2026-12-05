import { expect, test } from "bun:test";
import type { SourceTransport } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-source-client";
import { KabiroWorkspaceFileSearch } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-workspace-file-search";

function stubTransport(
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

test("KabiroWorkspaceFileSearch adapts @theia/file-search to kabiro-workspace:// with fuzzy ranking", async () => {
  const transport = stubTransport({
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
