import { expect, test } from "bun:test";
import { stripUnsupportedCitationReferences } from "./turn-publication";

test.each([
  ["First claim.[^2] Second claim.[^5]", [2, 5], "First claim.[^2] Second claim.[^5]"],
  ["Unsupported conclusion.[^1]", [], "Unsupported conclusion."],
  ["Unsupported conclusion [^1].", [], "Unsupported conclusion."],
  ["Claim one [^1] and claim two[^2].", [2], "Claim one and claim two[^2]."],
  ["Claim [^1][^2].", [], "Claim."],
  ["Claim [^1][^2][^3].", [3], "Claim [^3]."],
  ["[^1] Leading claim.[^2]", [2], "Leading claim.[^2]"],
  [
    "Line one.[^1]\nUse `[^1]` in Markdown.\n```md\nExample[^1] and [^2]\n```\nLine two.[^2]",
    [2],
    "Line one.\nUse `[^1]` in Markdown.\n```md\nExample[^1] and [^2]\n```\nLine two.[^2]",
  ],
  ["[^1]", [], ""],
] as const)("stripUnsupportedCitationReferences case %#", (input, refs, expected) => {
  expect(
    stripUnsupportedCitationReferences(
      input,
      refs.map((reference) => ({ reference })),
    ).trim(),
  ).toBe(expected);
});
