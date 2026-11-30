import { describe, expect, test } from "bun:test";
import {
  appendRequirementSectionMarkdown,
  composeRequirementMarkdown,
  parseRequirementMarkdown,
} from "./requirement-markdown";

describe("requirement-markdown", () => {
  test("round-trips summary, acceptance criteria, and out of scope cleanly", () => {
    const initial = {
      summary: "Apply a warm palette across the header and cards.",
      acceptanceCriteria: [
        "All buttons meet WCAG AA contrast.",
        "Dark mode preserves muted warm borders.",
      ],
      nonGoals: ["Do not redesign the settings drawer."],
    };

    const markdown = composeRequirementMarkdown(initial);
    expect(markdown).toContain("## Acceptance criteria");
    expect(markdown).toContain("- [ ] All buttons meet WCAG AA contrast.");
    expect(markdown).toContain("## Out of scope");

    const parsed = parseRequirementMarkdown(markdown);
    expect(parsed).toEqual(initial);
  });

  test("deleting acceptance criteria leaves an empty array with no ghost entries", () => {
    const markdown = "Just a plain ticket summary.";
    expect(parseRequirementMarkdown(markdown)).toEqual({
      summary: "Just a plain ticket summary.",
      acceptanceCriteria: [],
      nonGoals: [],
    });
  });

  test("extracts standalone markdown checkboxes as acceptance criteria when no heading is present", () => {
    const markdown = [
      "Add health endpoint.",
      "",
      "- [ ] GET /api/health returns 200 JSON",
      "- [x] Footer shows version badge",
    ].join("\n");

    const parsed = parseRequirementMarkdown(markdown);
    expect(parsed.acceptanceCriteria).toEqual([
      "GET /api/health returns 200 JSON",
      "Footer shows version badge",
    ]);
    expect(parsed.summary).toContain("Add health endpoint.");
  });

  test("appendRequirementSectionMarkdown adds heading once and appends items cleanly", () => {
    const first = appendRequirementSectionMarkdown("Build warm theme", "acceptance");
    expect(first).toBe("Build warm theme\n\n## Acceptance criteria\n- [ ] ");

    const second = appendRequirementSectionMarkdown(
      `${first}Buttons have warm accent`,
      "acceptance",
    );
    expect(second).toBe(
      "Build warm theme\n\n## Acceptance criteria\n- [ ] Buttons have warm accent\n- [ ] ",
    );

    const withOutOfScope = `${second.replace(/- \[ \] $/, "").trimEnd()}\n\n## Out of scope\n- Legacy drawer`;
    const insertedBeforeOutOfScope = appendRequirementSectionMarkdown(withOutOfScope, "acceptance");
    expect(insertedBeforeOutOfScope).toBe(
      "Build warm theme\n\n## Acceptance criteria\n- [ ] Buttons have warm accent\n- [ ] \n\n## Out of scope\n- Legacy drawer",
    );
  });
});
