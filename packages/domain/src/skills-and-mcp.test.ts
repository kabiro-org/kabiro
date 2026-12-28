import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as N from "../../../apps/kabiro/src/agents/skills/controller";
import { starterSkills } from "../../../apps/kabiro/src/agents/skills/starters";
import { resolveScopedChoice } from "./schema-primitives";
import * as S from "./skills-and-mcp";

const uid = () => crypto.randomUUID();
const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const reqSkillEntry = starterSkills.find((s) => s.content.key === "requirements-interview");
if (!reqSkillEntry) throw new Error("Missing requirements-interview starter skill");
const reqSkill = reqSkillEntry.content;
const mkEntry = (scope: "system" | "personal" = "system"): S.SkillLibraryEntry => {
  const id = uid();
  return {
    id,
    scope,
    ownerId: scope === "personal" ? uid() : null,
    projectId: null,
    editable: scope === "personal",
    current: { id, revision: 1, content: reqSkill },
  };
};
const mkC = (libraryId: string, o: Partial<S.LibraryChoice> = {}): S.LibraryChoice => ({
  libraryId,
  role: "planning",
  scope: "system",
  state: "enable",
  ...o,
});

test("skills library scoping, validation, starters, native manifest, MCPs, and covers", () => {
  const [id, sec] = [uid(), uid()];
  expect([
    resolveScopedChoice([mkC(id)], id, "planning")?.state,
    resolveScopedChoice([mkC(id), mkC(id, { scope: "personal", state: "disable" })], id, "planning")
      ?.state,
    resolveScopedChoice([mkC(id), mkC(id, { scope: "personal", state: "inherit" })], id, "planning")
      ?.state,
    resolveScopedChoice(
      [
        mkC(id, { state: "disable" }),
        mkC(id, { scope: "project", state: "enable" }),
        mkC(sec, { state: "disable" }),
      ],
      id,
      "planning",
    )?.state,
  ]).toEqual(["enable", "disable", "enable", "enable"]);

  const many = Array.from({ length: 17 }, () => mkEntry());
  const mc = many.map((e) => mkC(e.id, { state: "enable" }));
  expect(() => S.librarySkillAssignments(many, mc, "planning")).toThrow("At most 16");
  expect(S.librarySkillAssignments(many.slice(0, 16), mc, "planning")).toHaveLength(16);
  const [firstSkill, firstMeta] = [many[0], mc[0]];
  if (!firstSkill || !firstMeta) throw new Error("Missing fixture");
  expect(() =>
    S.librarySkillAssignments([firstSkill], [{ ...firstMeta, role: "build" }], "build"),
  ).toThrow("unavailable");

  const priv = mkEntry("personal");
  const pc = mkC(priv.id, { scope: "personal" });
  const sh = { ...priv, scope: "system" as const, ownerId: null };
  expect([
    S.librarySkillAssignments([priv], [pc], "planning"),
    S.librarySkillAssignments([priv], [pc], "planning", false),
    S.librarySkillAssignments(
      [sh],
      [{ ...pc, scope: "system", state: "disable" }, pc],
      "planning",
      false,
    ),
  ]).toEqual([[priv.id], [], []]);

  const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  expect(sha(S.skillContentInput.parse(reqSkill))).toBe(sha(reqSkill));
  for (const path of "../s.md references/../../s.md /etc/passwd references/r.sh references/%2e%2e/s.md https://e.org/f.md references\\s.md references/.env".split(
    " ",
  ))
    expect(ok(S.skillContentInput, { ...reqSkill, references: [{ path, body: "x" }] })).toBe(false);
  for (const ex of [
    { scripts: ["r.sh"] },
    { tools: ["approve-delivery"] },
    {
      instructions: "文".repeat(24_000),
      references: [{ path: "references/c.md", body: "文".repeat(16_000) }],
    },
  ])
    expect(ok(S.skillContentInput, { ...reqSkill, ...ex })).toBe(false);
  expect(starterSkills.filter((s) => s.enabled).map((s) => s.content.key)).toEqual([
    "requirements-interview",
    "diagnosing-bugs",
    "verify-completion",
  ]);
  for (const s of starterSkills) expect(ok(S.skillContentInput, s.content)).toBe(true);
  const rv = {
    id: uid(),
    revision: 1,
    content: { ...reqSkill, manualOnly: true },
  };
  expect(
    Buffer.from(N.nativeSkillManifest([rv]).files[0]?.body ?? "", "base64").toString(),
  ).toContain("disable-model-invocation: true");
  expect([
    N.invokedSkills("Please /requirements-interview now", [rv]),
    N.invokedSkills("Read https://e.test/requirements-interview", [rv]),
  ]).toEqual([[rv], []]);
  expect(() => N.invokedSkills("/requirements-interview", [rv, { ...rv, id: uid() }])).toThrow(
    "multiple",
  );
});
