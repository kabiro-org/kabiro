import { describe, expect, test } from "bun:test";
import type { RepositoryMirror } from "#domain/project";
import {
  clearMirrorToken,
  describeMirrorStatus,
  emptyMirrorDraft,
  formatMirrorTimestamp,
} from "./mirror-state";

describe("repository mirror state machine", () => {
  test("clears credentials from draft and formats mirror status/timestamp", () => {
    const draft = { ...emptyMirrorDraft(true), target: "https://example.com/a.git", token: "sec" };
    expect(clearMirrorToken(draft)).toEqual({ ...draft, token: "" });
    expect(formatMirrorTimestamp(null)).toBe("No attempt observed");

    const base: RepositoryMirror = {
      remoteName: "mirror-1",
      targetURL: "https://example.com/a.git",
      syncOnCommit: true,
      interval: "1h0m0s",
      branchFilter: "",
      lastAttempt: null,
      failed: false,
    };
    expect(describeMirrorStatus(base)).toBe("No successful synchronization confirmed yet.");
    expect(describeMirrorStatus({ ...base, lastAttempt: "2026-01-01T00:00:00Z" })).toBe(
      "Last observed attempt succeeded.",
    );
    expect(
      describeMirrorStatus({ ...base, lastAttempt: "2026-01-01T00:00:00Z", failed: true }),
    ).toBe("Last attempt failed. Check the target's access and protection rules.");
  });
});
