import { expect, test } from "bun:test";
import { createAgentFollower, firstChangedLine } from "./follow-agent";

const edit = (
  id: string,
  path: string,
  status: "running" | "completed" | "error" = "completed",
  diff?: string,
  name = "edit",
) => ({ id, activity: { name, status, navigation: { path, ...(diff ? { diff } : {}) } } });

test.each([
  ["@@ -1,3 +1,4 @@\n a\n b\n+c\n d", 3],
  ["@@ -10,2 +12,2 @@\n-old\n+new\n tail", 12],
  ["@@ -1,2 +1,1 @@\n a\n-b", undefined],
  ["-before\n+after", undefined],
  [undefined, undefined],
] as const)("firstChangedLine(%#) -> %s", (diff, expected) => {
  expect(firstChangedLine(diff)).toBe(expected);
});

test("createAgentFollower skips initial history, tracks bursts, diff updates, ignores non-edits, and resets per change", () => {
  const f1 = createAgentFollower();
  const first = edit("1", "a.ts");
  expect(f1.next("change", [first])).toBeUndefined();
  expect(f1.next("change", [first])).toBeUndefined();
  const burst = [first, edit("2", "b.ts"), edit("3", "c.ts", "running")];
  expect(f1.next("change", burst)).toEqual({ path: "c.ts" });
  expect(f1.next("change", burst)).toBeUndefined();

  const f2 = createAgentFollower();
  f2.next("change", []);
  expect(f2.next("change", [edit("1", "a.ts", "running")])).toEqual({ path: "a.ts" });
  expect(f2.next("change", [edit("1", "a.ts", "completed", "@@ -1,1 +5,2 @@\n+x\n y")])).toEqual({
    path: "a.ts",
    line: 5,
  });
  expect(f2.next("change", [edit("1", "a.ts", "error")])).toBeUndefined();
  expect(f2.next("change", [edit("2", "b.ts", "completed", undefined, "read")])).toBeUndefined();
  expect(f2.next("other", [edit("3", "c.ts")])).toBeUndefined();
  expect(f2.next("other", [edit("3", "c.ts"), edit("4", "d.ts")])).toEqual({ path: "d.ts" });
});
