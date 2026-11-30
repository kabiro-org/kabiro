import { describe, expect, test } from "bun:test";
import { stripUnsupportedCitationReferences } from "./citations";

describe("stripUnsupportedCitationReferences", () => {
  test("preserves supported inline footnote markers and non-sequential numbers", () => {
    expect(
      stripUnsupportedCitationReferences("First claim.[^2] Second claim.[^5]", [
        { reference: 2 },
        { reference: 5 },
      ]),
    ).toBe("First claim.[^2] Second claim.[^5]");
  });

  test("strips unsupported inline markers cleanly without leaving broken spacing", () => {
    expect(stripUnsupportedCitationReferences("Unsupported conclusion.[^1]", [])).toBe(
      "Unsupported conclusion.",
    );
    expect(stripUnsupportedCitationReferences("Unsupported conclusion [^1].", [])).toBe(
      "Unsupported conclusion.",
    );
    expect(
      stripUnsupportedCitationReferences("Claim one [^1] and claim two[^2].", [{ reference: 2 }]),
    ).toBe("Claim one and claim two[^2].");
    expect(stripUnsupportedCitationReferences("Claim [^1][^2].", [])).toBe("Claim.");
    expect(stripUnsupportedCitationReferences("Claim [^1][^2][^3].", [{ reference: 3 }])).toBe(
      "Claim [^3].",
    );
    expect(stripUnsupportedCitationReferences("[^1] Leading claim.[^2]", [{ reference: 2 }])).toBe(
      "Leading claim.[^2]",
    );
  });

  test("preserves newlines and code spans or fenced code blocks containing footnote syntax", () => {
    const input = [
      "Line one.[^1]",
      "Use `[^1]` in Markdown.",
      "```md",
      "Example[^1] and [^2]",
      "```",
      "Line two.[^2]",
    ].join("\n");
    expect(stripUnsupportedCitationReferences(input, [{ reference: 2 }])).toBe(
      [
        "Line one.",
        "Use `[^1]` in Markdown.",
        "```md",
        "Example[^1] and [^2]",
        "```",
        "Line two.[^2]",
      ].join("\n"),
    );
  });

  test("leaves empty text when a response contained only an unsupported footnote", () => {
    expect(stripUnsupportedCitationReferences("[^1]", []).trim()).toBe("");
  });
});
