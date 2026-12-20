import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as N from "../../../apps/kabiro/src/agents/skills/controller";
import { starterSkills } from "../../../apps/kabiro/src/agents/skills/starters";
import { fixtureValue } from "../../../test/fixtures/value";
import { resolveScopedChoice } from "./schema-primitives";
import * as M from "./skills-and-mcp";
import * as SK from "./skills-and-mcp";
import * as SL from "./skills-and-mcp";

const requirementsInterviewSkill = fixtureValue(
  starterSkills.find((skill) => skill.content.key === "requirements-interview"),
  "requirements-interview starter skill",
).content;

const uid = () => crypto.randomUUID();

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

const mkEntry = (scope: "system" | "personal" = "system") => ({
  id: uid(),
  scope,
  ownerId: scope === "personal" ? uid() : null,
  projectId: null,
  editable: scope === "personal",
  current: {
    id: uid(),
    revision: 1,
    content: requirementsInterviewSkill,
    digest: "a".repeat(64),
  },
});

const mkC = (libraryId: string, o: Partial<SL.LibraryChoice> = {}): SL.LibraryChoice => ({
  libraryId,
  role: "planning",
  scope: "system",
  state: "enable",
  ...o,
});

test("skill library, skills schema, starters, import preview, native invocation, MCPs, and covers", () => {
  const [id, sec] = [uid(), uid()];
  const ch: SL.LibraryChoice[] = [mkC(id)];
  expect(resolveScopedChoice(ch, id, "planning")?.state).toBe("enable");
  ch.push(mkC(id, { scope: "personal", state: "disable" }));
  expect(resolveScopedChoice(ch, id, "planning")?.state).toBe("disable");
  ch[1] = { ...fixtureValue(ch[1], "c1"), state: "inherit" };
  expect(resolveScopedChoice(ch, id, "planning")?.state).toBe("enable");
  ch[0] = { ...fixtureValue(ch[0], "c0"), state: "required" };
  ch[1] = { ...ch[1], state: "disable" };
  expect(resolveScopedChoice(ch, id, "planning")?.state).toBe("required");
  ch.push(mkC(sec));
  expect(resolveScopedChoice(ch, sec, "planning")?.state).toBe("enable");

  const many = Array.from({ length: 17 }, () => mkEntry());
  const mc = many.map((e) => mkC(e.id, { state: "required" }));
  expect(() => SL.librarySkillAssignments(many, mc, "planning")).toThrow("At most 16");
  const [e0, c0] = [fixtureValue(many[0], "e0"), fixtureValue(mc[0], "c0")];
  expect(SL.librarySkillAssignments(many.slice(0, 16), mc, "planning")).toHaveLength(16);
  expect(() => SL.librarySkillAssignments([e0], [{ ...c0, role: "build" }], "build")).toThrow(
    "unavailable",
  );
  expect(SL.librarySkillAssignments([e0], [c0], "planning")).toEqual([
    { revisionId: e0.current.id, required: true },
  ]);

  const priv = mkEntry("personal");
  const pc = mkC(priv.id, { scope: "personal" });
  const sh = { ...priv, scope: "system" as const, ownerId: null };
  const sd = { ...pc, scope: "system" as const, state: "disable" as const };
  expect([
    SL.librarySkillAssignments([priv], [pc], "planning"),
    SL.librarySkillAssignments([priv], [pc], "planning", false),
    SL.librarySkillAssignments([priv], [{ ...pc, scope: "project" }], "planning", false),
    SL.librarySkillAssignments([sh], [sd, pc], "planning", false),
  ]).toEqual([[{ revisionId: priv.current.id, required: false }], [], [], []]);

  const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const parsed = SK.skillContentInput.parse(requirementsInterviewSkill);
  expect(sha(parsed)).toBe(sha(requirementsInterviewSkill));
  expect(
    ok(SK.skillContentInput, {
      key: "corp",
      name: "C",
      description: "D",
      instructions: "I",
      roles: ["planning", "build"],
      references: [],
    }),
  ).toBe(true);
  for (const path of "../s.md references/../../s.md /etc/passwd references/r.sh references/%2e%2e/s.md https://e.org/f.md references\\s.md references/.env references/a.md/s.md".split(
    " ",
  ))
    expect(
      ok(SK.skillContentInput, {
        ...requirementsInterviewSkill,
        references: [{ path, body: "x" }],
      }),
    ).toBe(false);
  const badEx = [
    { scripts: ["r.sh"] },
    { tools: ["approve-delivery"] },
    {
      instructions: "文".repeat(24_000),
      references: [{ path: "references/c.md", body: "文".repeat(16_000) }],
    },
  ];
  for (const ex of badEx)
    expect(ok(SK.skillContentInput, { ...requirementsInterviewSkill, ...ex })).toBe(false);
  const dup = uid();
  expect([
    ok(SK.skillRevisionIDsInput, [dup, dup]),
    ok(SK.skillRevisionIDsInput, Array.from({ length: 17 }, uid)),
  ]).toEqual([false, false]);

  expect(starterSkills.filter((s) => s.enabled).map((s) => s.content.key)).toEqual([
    "requirements-interview",
    "diagnosing-bugs",
    "verify-completion",
  ]);
  for (const s of starterSkills) expect(ok(SK.skillContentInput, s.content)).toBe(true);
  expect(starterSkills.find((s) => s.content.key === "grill-me")?.content.manualOnly).toBe(true);

  const rv = {
    id: uid(),
    revision: 1,
    content: { ...requirementsInterviewSkill, manualOnly: true },
    digest: "a".repeat(64),
  };
  expect(
    Buffer.from(fixtureValue(N.nativeSkillManifest([rv]).files[0], "f0").body, "base64").toString(),
  ).toContain("disable-model-invocation: true");
  expect([
    N.invokedSkills("Please /requirements-interview now", [rv]),
    N.invokedSkills("Read https://e.test/requirements-interview", [rv]),
  ]).toEqual([[rv], []]);
  expect(() => N.invokedSkills("/requirements-interview", [rv, { ...rv, id: uid() }])).toThrow(
    "multiple",
  );

  const rec0 = M.recommendedMCPs[0];
  for (const d of M.recommendedMCPs)
    expect([ok(M.mcpDefinition, d), ok(M.mcpSaveContent, d)]).toEqual([true, true]);
  for (const endpoint of "http://e.com/m file:///tmp/m https://u:s@e.com/m https://e.com/m?access_token=s https://e.com/m#s".split(
    " ",
  ))
    expect(ok(M.mcpDefinition, { ...rec0, endpoint })).toBe(false);
  const privUrls =
    "https://localhost/m https://t.localhost/m https://intranet/m https://p.local/m https://w.internal/m https://127.0.0.1/m https://10.0.0.5/m https://[::1]/m https://[2::1]/ https://[200::1]/ https://[3ff::1]/ https://e.com:8443/m";
  for (const endpoint of privUrls.split(" ")) {
    const r = M.mcpSaveContent.safeParse({ ...rec0, endpoint });
    expect([r.success, r.error?.issues[0]?.message.includes("public HTTPS endpoint")]).toEqual([
      false,
      true,
    ]);
  }
  for (const endpoint of [
    "https://mcp.example.com/mcp",
    "https://1.1.1.1/mcp",
    "https://[2606:4700:4700::1111]/mcp",
  ])
    expect(ok(M.mcpSaveContent, { ...rec0, endpoint })).toBe(true);
  expect([
    M.publicMCPAddress("8.8.8.8"),
    M.publicMCPAddress("999.1.1.1"),
    M.publicMCPAddress("e.com"),
  ]).toEqual([true, false, false]);

  const lid = uid();
  const b: M.MCPChoice = {
    libraryId: lid,
    revisionId: uid(),
    role: "build",
    scope: "system",
    state: "enable",
    version: 1,
  };
  const pr: M.MCPChoice = { ...b, scope: "project", state: "disable" };
  const pe: M.MCPChoice = { ...b, scope: "personal", state: "enable" };
  expect([
    resolveScopedChoice([b, pr, pe], lid, "build")?.scope,
    resolveScopedChoice([b, pr, pe], lid, "build", false)?.state,
    resolveScopedChoice([{ ...b, state: "required" }, pr, pe], lid, "build")?.scope,
    resolveScopedChoice([b], lid, "planning"),
    resolveScopedChoice([b], uid(), "build"),
  ]).toEqual(["personal", "disable", "system", undefined, undefined]);

  expect(M.COVER_KEYS).toHaveLength(30);
  expect(M.libraryCoverCatalog.map((item) => item.key)).toEqual([...M.COVER_KEYS]);
  expect(M.libraryCoverCatalog[0]).toEqual({ key: "folded-planes", name: "Folded planes" });
  expect([
    M.libraryCoverURL("folded-planes", "skill"),
    M.libraryCoverURL("folded-planes", "mcp"),
    M.parseLibraryCoverKey("folded-planes"),
    M.parseLibraryCoverKey("unknown-cover"),
    M.parseLibraryCoverKey(null),
    M.parseLibraryCoverKey(undefined),
  ]).toEqual([
    "/art/library/folded-planes-skill.webp",
    "/art/library/folded-planes-mcp.webp",
    "folded-planes",
    null,
    null,
    null,
  ]);
  expect([
    ok(M.libraryCoverInput, { libraryId: uid(), key: "folded-planes" }),
    ok(M.libraryCoverInput, { libraryId: uid(), key: "not-a-cover" }),
    ok(M.libraryCoverInput, { libraryId: "not-a-uuid", key: "folded-planes" }),
    ok(M.libraryCoverInput, { libraryId: uid(), key: "folded-planes", extra: true }),
  ]).toEqual([true, false, false, false]);
  const publicDir = resolve(import.meta.dir, "../../../apps/kabiro/public");
  for (const key of M.COVER_KEYS) {
    expect(existsSync(resolve(publicDir, M.libraryCoverURL(key, "skill").slice(1)))).toBe(true);
    expect(existsSync(resolve(publicDir, M.libraryCoverURL(key, "mcp").slice(1)))).toBe(true);
  }
});
