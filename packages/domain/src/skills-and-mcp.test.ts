import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as N from "../../../apps/kabiro/src/agents/skills/controller";
import { previewSkillImport } from "../../../apps/kabiro/src/agents/skills/library-controller";
import { requirementsInterviewSkill } from "../../../apps/kabiro/src/agents/skills/reviewed";
import { starterSkills } from "../../../apps/kabiro/src/agents/skills/starters";
import { fixtureValue } from "../../../test/fixtures/value";
import * as LC from "./skills-and-mcp";
import * as M from "./skills-and-mcp";
import * as SK from "./skills-and-mcp";
import * as SL from "./skills-and-mcp";

const uid = () => crypto.randomUUID();

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

const mkEntry = (pub: boolean | boolean[] = true, scope: "system" | "personal" = "system") => ({
  id: uid(),
  scope,
  ownerId: scope === "personal" ? uid() : null,
  projectId: null,
  editable: scope === "personal",
  revisions: (Array.isArray(pub) ? pub : [pub]).map((published, i) => ({
    id: uid(),
    revision: i + 1,
    content: requirementsInterviewSkill,
    digest: "a".repeat(64),
    published,
  })),
});

const mkC = (
  libraryId: string,
  revisionId: string,
  o: Partial<SL.LibraryChoice> = {},
): SL.LibraryChoice => ({
  libraryId,
  revisionId,
  role: "planning",
  scope: "system",
  state: "enable",
  version: 1,
  ...o,
});

test("skill library, skills schema, starters, import preview, native invocation, MCPs, and covers", () => {
  const [id, rev, next, sec] = [uid(), uid(), uid(), uid()];
  const ch: SL.LibraryChoice[] = [mkC(id, rev)];
  expect(SL.resolveLibraryChoice(ch, id, "planning")?.revisionId).toBe(rev);
  ch.push(mkC(id, rev, { scope: "personal", state: "disable" }));
  expect(SL.resolveLibraryChoice(ch, id, "planning")?.state).toBe("disable");
  ch[1] = { ...fixtureValue(ch[1], "c1"), state: "inherit", version: 2 };
  ch[0] = { ...fixtureValue(ch[0], "c0"), revisionId: next };
  expect(SL.resolveLibraryChoice(ch, id, "planning")?.revisionId).toBe(next);
  ch[0] = { ...ch[0], state: "required" };
  ch[1] = { ...ch[1], state: "enable", revisionId: rev };
  expect(SL.resolveLibraryChoice(ch, id, "planning")?.revisionId).toBe(next);
  ch.push(mkC(sec, rev));
  expect(SL.resolveLibraryChoice(ch, sec, "planning")?.state).toBe("enable");

  const unpub = mkEntry([false, true]);
  const uc = [mkC(unpub.id, fixtureValue(unpub.revisions[0], "r0").id)];
  expect(() => SL.librarySkillAssignments([unpub], uc, "planning")).toThrow("unavailable");
  expect(SL.librarySkillsAvailable([unpub], uc, "planning")).toBe(false);
  uc[0] = { ...fixtureValue(uc[0], "uc0"), state: "disable" };
  expect([
    SL.librarySkillAssignments([unpub], uc, "planning"),
    SL.librarySkillsAvailable([unpub], uc, "planning"),
  ]).toEqual([[], true]);

  const many = Array.from({ length: 17 }, () => mkEntry(true));
  const mc = many.map((e) =>
    mkC(e.id, fixtureValue(e.revisions[0], "r").id, { state: "required" }),
  );
  expect(() => SL.librarySkillAssignments(many, mc, "planning")).toThrow("At most 16");
  const [e0, c0] = [fixtureValue(many[0], "e0"), fixtureValue(mc[0], "c0")];
  expect([
    SL.librarySkillsAvailable(many, mc, "planning"),
    SL.librarySkillsAvailable(many.slice(0, 16), mc, "planning"),
    SL.librarySkillsAvailable([e0], [{ ...c0, role: "build" }], "build"),
    SL.librarySkillsAvailable([e0], [{ ...c0, revisionId: uid() }], "planning"),
  ]).toEqual([false, true, false, false]);

  const priv = mkEntry(false, "personal");
  const pc = mkC(priv.id, fixtureValue(priv.revisions[0], "r").id, { scope: "personal" });
  const sh = { ...priv, scope: "system" as const, ownerId: null };
  const sd = { ...pc, scope: "system" as const, state: "disable" as const };
  expect([
    SL.librarySkillsAvailable([priv], [pc], "planning"),
    SL.librarySkillsAvailable([priv], [pc], "planning", false),
    SL.librarySkillAssignments([priv], [pc], "planning", false),
    SL.librarySkillAssignments([priv], [{ ...pc, scope: "project" }], "planning", false),
    SL.librarySkillAssignments([sh], [sd, pc], "planning", false),
  ]).toEqual([false, true, [], [], []]);

  const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const parsed = SK.skillContentInput.parse(requirementsInterviewSkill);
  expect(sha(parsed)).toBe(sha(requirementsInterviewSkill));
  const txt = SK.skillInstructionText([
    { id: uid(), revision: 1, content: parsed, digest: "a".repeat(64), published: true },
  ]);
  expect([
    txt.includes(parsed.instructions),
    txt.includes(parsed.references[0]?.body ?? "x"),
    parsed.origin?.commit.length,
    parsed.origin?.licenceText.includes("Matt Pocock"),
  ]).toEqual([true, true, 40, true]);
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
    { origin: { ...requirementsInterviewSkill.origin, commit: "main" } },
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
  for (const s of starterSkills)
    expect([
      ok(SK.skillContentInput, s.content),
      s.content.sourceSkill?.includes("---"),
      s.content.origin?.commit.length === 40,
      (s.content.origin?.licenceText.length ?? 0) > 100,
    ]).toEqual([true, true, true, true]);
  expect(starterSkills.find((s) => s.content.key === "grill-me")?.content.manualOnly).toBe(true);

  const orig = "---\nname: corp\ndescription: brand\n---\nUse assets/logo.png.\n";
  const files = [
    { path: "SKILL.md", body: orig, encoding: "utf8" },
    { path: "assets/logo.png", body: "AAECAw==", encoding: "base64" },
  ];
  const prev = previewSkillImport({ files });
  expect([prev.content.sourceSkill, prev.content.files?.[0]?.body, prev.content.origin]).toEqual([
    orig,
    "AAECAw==",
    undefined,
  ]);
  const scr = previewSkillImport({
    files: [...files, { path: "scripts/c.sh", body: "echo", encoding: "utf8" }],
  });
  expect([scr.content.roles, scr.warnings.join(" ").includes("Build only")]).toEqual([
    ["build"],
    true,
  ]);
  for (const path of "../s assets/../s /etc/passwd assets\\s".split(" "))
    expect(() =>
      previewSkillImport({ files: [...files, { path, body: "s", encoding: "utf8" }] }),
    ).toThrow();

  const rv = {
    id: uid(),
    revision: 1,
    content: { ...requirementsInterviewSkill, manualOnly: true },
    digest: "a".repeat(64),
    published: true,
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
  const msgs = [
    {
      id: "n",
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "skill",
          state: { status: "completed", input: { id: `kabiro-${rv.id}` } },
        },
      ],
    },
    { id: "cur", type: "user" },
    { id: "old", type: "skill", skill: `kabiro-${uid()}` },
  ];
  expect([
    N.observedNativeSkillIds(msgs, "cur", [rv.id]),
    N.observedNativeSkillIds(msgs, "absent", [rv.id]),
  ]).toEqual([[rv.id], []]);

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
    M.resolveMCPChoice([b, pr, pe], lid, "build")?.scope,
    M.resolveMCPChoice([b, pr, pe], lid, "build", false)?.state,
    M.resolveMCPChoice([{ ...b, state: "required" }, pr, pe], lid, "build")?.scope,
    M.resolveMCPChoice([b], lid, "planning"),
    M.resolveMCPChoice([b], uid(), "build"),
  ]).toEqual(["personal", "disable", "system", undefined, undefined]);

  const tool = {
    name: "read",
    description: "R",
    inputSchema: { type: "object" as const },
    digest: "a".repeat(64),
    readOnlyHint: false,
  };
  expect(() =>
    M.validateMCPSelection([tool], [{ name: "read", digest: tool.digest }]),
  ).not.toThrow();
  for (const sel of [
    [],
    [{ name: "read", digest: "b".repeat(64) }],
    [{ name: "write", digest: tool.digest }],
    [tool, tool],
  ])
    expect(() => M.validateMCPSelection([tool], sel)).toThrow();

  expect([
    LC.libraryCoverCatalog.length,
    new Set(LC.libraryCoverCatalog.map((c) => c.key)).size,
    new Set(LC.libraryCoverCatalog.map((c) => c.name)).size,
  ]).toEqual([30, 30, 30]);
  const cid = "10000000-0000-4000-8000-000000000001";
  const defs = Array.from({ length: 300 }, (_, i) =>
    LC.defaultLibraryCover(`10000000-0000-4000-8000-${String(i).padStart(12, "0")}`),
  );
  expect(LC.defaultLibraryCover(cid)).toBe(LC.defaultLibraryCover(cid));
  expect([
    new Set(defs).size,
    defs.every((k) => LC.libraryCoverCatalog.some((c) => c.key === k)),
  ]).toEqual([30, true]);
  const cov = { libraryId: uid(), key: "woven-ribbons" as const, expectedVersion: 1 };
  expect(LC.libraryCoverInput.parse(cov)).toEqual(cov);
  for (const ex of [
    { key: "https://e.com/i.webp" },
    { key: "../skills/x" },
    { key: "" },
    { expectedVersion: -1 },
    { content: {} },
  ])
    expect(ok(LC.libraryCoverInput, { ...cov, ...ex })).toBe(false);
});
