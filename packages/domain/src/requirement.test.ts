import { expect, test } from "bun:test";
import { canonicalRequirementContent, countAcceptanceCriteria } from "./requirement";

test.each([
  [null, 0],
  [undefined, 0],
  ["", 0],
  ["broken", 0],
  ["null", 0],
  ["[]", 0],
  ['{"acceptanceCriteria":null}', 0],
  ['{"acceptanceCriteria":"criterion"}', 0],
  ['{"acceptanceCriteria":[]}', 0],
  ['{"acceptanceCriteria":["a","b"]}', 2],
] as const)("counts acceptance criteria safely: %s", (raw, count) => {
  expect(countAcceptanceCriteria(raw)).toBe(count);
});

test("requirement canonicalization trims fields and rejects duplicate criteria", () => {
  const canonical = canonicalRequirementContent({
    summary: "  Export audit data  ",
    acceptanceCriteria: ["CSV downloads"],
    nonGoals: [],
  });
  expect(JSON.parse(canonical)).toEqual({
    summary: "Export audit data",
    acceptanceCriteria: ["CSV downloads"],
    nonGoals: [],
  });
  expect(() =>
    canonicalRequirementContent({
      summary: "Export",
      acceptanceCriteria: ["CSV", "CSV"],
      nonGoals: [],
    }),
  ).toThrow("duplicates");
});
