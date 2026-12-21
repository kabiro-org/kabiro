import { describe, expect, test } from "bun:test";
import { isUuid, parseProjectIDFromPath, settingsSearchSchema, systemSearchSchema } from "./params";

describe("navigation params and search schemas", () => {
  const projectID = "00000000-0000-4000-8000-000000000001";
  const ticketID = "00000000-0000-4000-8000-000000000002";

  test.each([
    [projectID, true],
    ["not-a-uuid", false],
    ["", false],
    [undefined, false],
  ] as const)("isUuid(%o) -> %s", (input, expected) => {
    expect(isUuid(input)).toBe(expected);
  });

  test.each([
    [`/projects/${projectID}`, true, projectID],
    [`/projects/${projectID}/tickets/${ticketID}`, true, projectID],
    ["/projects/not-a-uuid", true, undefined],
    ["/projects/not-a-uuid", false, "not-a-uuid"],
    ["/projects/%E0%A4%A", false, undefined],
    ["/settings", true, undefined],
  ] as const)("parseProjectIDFromPath(%s, %s) -> %o", (path, requireUuid, expected) => {
    expect(parseProjectIDFromPath(path, requireUuid)).toBe(expected);
  });

  test("validates system and settings route search params with safe fallback", () => {
    expect(systemSearchSchema.parse({ tab: "signals" })).toEqual({ tab: "signals" });
    expect(systemSearchSchema.parse({ tab: "invalid" })).toEqual({ tab: undefined });
    expect(settingsSearchSchema.parse({ scope: "project", category: "monitoring" })).toEqual({
      scope: "project",
      category: "monitoring",
    });
    expect(settingsSearchSchema.parse({ scope: "bogus", category: "nope" })).toEqual({
      scope: undefined,
      category: undefined,
    });
  });
});
