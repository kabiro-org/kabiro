import { describe, expect, test } from "bun:test";
import { assertOpenCodeSessionMatches } from "./turn-lifecycle";

describe("agent turn lifecycle helpers", () => {
  test("assertOpenCodeSessionMatches validates session identity, directory, and kabiro model", () => {
    const valid = {
      id: "ses_1",
      location: { directory: "/workspace" },
      model: { providerID: "kabiro", id: "gpt-5" },
    };
    expect(() =>
      assertOpenCodeSessionMatches(
        valid,
        { sessionID: "ses_1", directory: "/workspace", modelID: "gpt-5" },
        "mismatch",
      ),
    ).not.toThrow();
    expect(() =>
      assertOpenCodeSessionMatches(
        { ...valid, model: { providerID: "openai", id: "gpt-5" } },
        { sessionID: "ses_1", directory: "/workspace", modelID: "gpt-5" },
        "custom mismatch",
      ),
    ).toThrow("custom mismatch");
  });
});
