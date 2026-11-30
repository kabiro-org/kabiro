import { describe, expect, test } from "bun:test";
import { diffSpecProposals } from "./conversation-proposal-diff";

describe("diffSpecProposals", () => {
  test("returns undefined when there is no previous snapshot", () => {
    expect(
      diffSpecProposals(undefined, {
        title: "First spec",
        summary: "Add feature",
        acceptanceCriteria: ["Works end to end"],
      }),
    ).toBeUndefined();
  });

  test("identifies title, summary, added, and removed acceptance criteria", () => {
    const diff = diffSpecProposals(
      {
        title: "Avatar support",
        summary: "Allow uploading avatars.",
        acceptanceCriteria: ["Supports PNG", "Max 5MB"],
      },
      {
        title: "Profile & Avatar support",
        summary: "Allow editing display name and uploading cropped avatars.",
        acceptanceCriteria: ["Supports PNG", "Crops to 128x128 square"],
      },
    );
    expect(diff?.hasDiff).toBe(true);
    expect(diff?.titleChange).toEqual({
      before: "Avatar support",
      after: "Profile & Avatar support",
    });
    expect(diff?.summaryChange?.before).toBe("Allow uploading avatars.");
    expect(diff?.addedCount).toBe(1);
    expect(diff?.removedCount).toBe(1);
    expect(diff?.criteria).toEqual([
      { kind: "removed", text: "Max 5MB" },
      { kind: "unchanged", text: "Supports PNG" },
      { kind: "added", text: "Crops to 128x128 square" },
    ]);
  });

  test("reports hasDiff=false when only whitespace differs", () => {
    const diff = diffSpecProposals(
      {
        title: "Same title",
        summary: "Clean   summary",
        acceptanceCriteria: ["Criterion one"],
      },
      {
        title: " Same title ",
        summary: "Clean summary",
        acceptanceCriteria: ["  Criterion   one "],
      },
    );
    expect(diff?.hasDiff).toBe(false);
    expect(diff?.addedCount).toBe(0);
    expect(diff?.removedCount).toBe(0);
  });
});
