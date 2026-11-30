import { expect, test } from "bun:test";
import type { SourceTransport } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/factory-source-client";
import { FactoryWorkspaceFileSearch } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/factory-workspace-file-search";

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

test("FactoryWorkspaceFileSearch adapts @theia/file-search to factory-workspace:// with fuzzy ranking", async () => {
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

  const search = new FactoryWorkspaceFileSearch(transport);
  const results = await search.find("invexp", {
    rootUris: ["factory-workspace://ws-1/"],
    limit: 10,
  });

  expect(results).toEqual(["factory-workspace://ws-1/src/invoice-export.ts"]);

  const all = await search.find("", { rootUris: ["factory-workspace://ws-1/"], limit: 10 });
  expect(all).toEqual([
    "factory-workspace://ws-1/README.md",
    "factory-workspace://ws-1/src/index.ts",
    "factory-workspace://ws-1/src/invoice-export.ts",
  ]);
});
