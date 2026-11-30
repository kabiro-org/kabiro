import { expect, test } from "bun:test";
import { documentBlocks } from "./document-model";
import { documentSlash, filterDocumentBlocks, voiceSlashCommand } from "./document-slash";

test("keeps slash query open while typing and removes the entire command token", () => {
  expect(documentSlash("/t")).toEqual({ query: "t", length: 2 });
  expect(documentSlash("A paragraph /table")).toEqual({ query: "table", length: 6 });
  expect(documentSlash("/voice")).toEqual({ query: "voice", length: 6 });
  expect(documentSlash("https://example.com/t")).toBeUndefined();
  expect(documentSlash("a/b")).toBeUndefined();
  expect(documentSlash("/table ")).toBeUndefined();
  expect(filterDocumentBlocks(documentBlocks, "ta").map((block) => block.id)).toEqual(["table"]);
  expect(filterDocumentBlocks(documentBlocks, "t").map((block) => block.id)).toContain("paragraph");
  expect(filterDocumentBlocks(documentBlocks, "unmatched")).toEqual([]);
});

test("matches the /voice slash command by id, command, label and keywords", () => {
  const items = [...documentBlocks, voiceSlashCommand];
  expect(filterDocumentBlocks(items, "voice").map((block) => block.id)).toEqual(["voice"]);
  expect(filterDocumentBlocks(items, "dictate").map((block) => block.id)).toEqual(["voice"]);
  expect(filterDocumentBlocks(items, "mic").map((block) => block.id)).toEqual(["voice"]);
  expect(filterDocumentBlocks(items, "").map((block) => block.id)).toContain("voice");
});
