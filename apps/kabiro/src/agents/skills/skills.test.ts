import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  type LibraryChoice,
  libraryCoverURL,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRevision,
  skillContentInput,
} from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import {
  hashSkillContent,
  invokedSkills,
  nativeInputSkills,
  nativeSkillId,
  nativeSkillManifest,
} from "./controller";
import {
  resolveManagementScope,
  resolveSkillScope,
  type SkillFilters,
  skillAvailability,
  skillCover,
  visibleSkillEntries,
} from "./library-state";
import { starterSkills } from "./starters";

const requirementsInterviewSkill = fixtureValue(starterSkills[0]?.content, "requirements starter");

describe("skill library, native input, starters, and content hashing", () => {
  test("library scope resolution", () => {
    const view: SkillLibraryView = {
      canManageProject: true,
      canManageSystem: true,
      entries: [],
      choices: [],
    };
    expect(resolveSkillScope(view, "proj-1", false, "project")).toBe("personal");
    expect(resolveManagementScope(view, "proj-1", "project")).toBe("project");
    expect(resolveSkillScope(view, "proj-1", true, "system")).toBe("system");
    expect(resolveManagementScope({ ...view, canManageSystem: false }, "proj-1", "system")).toBe(
      "project",
    );
    expect(resolveManagementScope({ ...view, canManageProject: false }, "proj-1", "project")).toBe(
      "system",
    );
  });

  test("availability inheritance, scope isolation, and metadata filters", () => {
    const entry: SkillLibraryEntry = {
      id: "library",
      scope: "system",
      ownerId: null,
      projectId: null,
      editable: false,
      current: {
        id: "rev-2",
        revision: 2,
        digest: "a".repeat(64),
        content: {
          key: "review-code",
          name: "Code review",
          description: "Inspect changed source before delivery.",
          instructions: "Read the diff.",
          roles: ["build"],
          references: [],
        },
      },
    };
    const choice = (
      scope: LibraryChoice["scope"],
      state: LibraryChoice["state"],
      role: LibraryChoice["role"] = "build",
    ): LibraryChoice => ({
      libraryId: entry.id,
      scope,
      state,
      role,
    });
    const filters: SkillFilters = { query: "", owner: "all", role: "all", availability: "all" };

    expect(
      skillAvailability(
        entry,
        [choice("system", "enable"), choice("project", "required"), choice("personal", "disable")],
        "personal",
        "build",
      ),
    ).toMatchObject({
      enabled: true,
      required: true,
      locked: true,
    });

    const scoped = [
      choice("system", "disable"),
      choice("project", "enable"),
      choice("personal", "disable"),
    ];
    expect(skillAvailability(entry, scoped, "project", "build").enabled).toBe(true);
    expect(skillAvailability(entry, scoped, "system", "build").enabled).toBe(false);
    expect(skillAvailability(entry, scoped, "personal", "build").enabled).toBe(false);
    expect(skillAvailability(entry, [], "personal", "build").enabled).toBe(false);
    expect(
      skillAvailability(entry, [choice("personal", "disable")], "personal", "build"),
    ).toMatchObject({
      enabled: false,
    });

    const buildChoices = [choice("system", "enable", "build")];
    for (const [choices, patch, expected] of [
      [buildChoices, { role: "build" as const }, true],
      [buildChoices, { role: "planning" as const }, false],
      [[], { role: "planning" as const }, false],
      [buildChoices, { query: "CODE REVIEW" }, true],
      [buildChoices, { query: "review-code" }, true],
      [buildChoices, { owner: "personal" as const }, false],
      [buildChoices, { availability: "enabled" as const }, true],
      [buildChoices, { availability: "disabled" as const }, false],
    ] as const) {
      expect(
        visibleSkillEntries(
          { entries: [entry], choices: [...choices] } as SkillLibraryView,
          false,
          "personal",
          { ...filters, ...patch },
        ).length === 1,
      ).toBe(expected);
    }
  });

  test("nativeInputSkills, invokedSkills, manifest generation, and built-in starters", () => {
    const mkRev = (id: string, key: string, manualOnly = false): SkillRevision => ({
      id,
      revision: 1,
      content: { ...requirementsInterviewSkill, key, roles: ["build"], manualOnly },
      digest: "a".repeat(64),
    });
    const req = mkRev("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "required-rule");
    const opt = mkRev("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "optional-guidance");
    const man = mkRev("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "manual-review", true);

    expect(nativeInputSkills("Implement the approved work.", [req, opt], [req.id])).toEqual([
      { id: nativeSkillId(req) },
    ]);
    expect(nativeInputSkills("Implement the approved work.", [man], [man.id])).toEqual([]);
    expect(nativeInputSkills("Use /manual-review.", [man], [man.id])).toEqual([
      { id: nativeSkillId(man) },
    ]);
    expect(
      nativeInputSkills("Use /required-rule and /manual-review.", [req, opt, man], [req.id]),
    ).toEqual([{ id: nativeSkillId(req) }, { id: nativeSkillId(man) }]);
    expect(nativeInputSkills("Implement the approved work.", [req, opt], [])).toEqual([]);
    expect(nativeInputSkills("Use /optional-guidance.", [req, opt], [])).toEqual([
      { id: nativeSkillId(opt) },
    ]);
    expect(invokedSkills("Please /required-rule now", [req, opt])).toEqual([req]);
    expect(invokedSkills("Read https://example.test/required-rule", [req, opt])).toEqual([]);

    const manifest = nativeSkillManifest([man]);
    expect(manifest.files.map((f) => f.path)).toEqual([
      `${nativeSkillId(man)}/SKILL.md`,
      `${nativeSkillId(man)}/references/decision-checklist.md`,
    ]);
    expect(Buffer.from(manifest.files[0]?.body ?? "", "base64").toString()).toContain(
      "disable-model-invocation: true",
    );

    expect(starterSkills).toHaveLength(7);
    expect(starterSkills.filter((s) => s.enabled).map((s) => s.content.key)).toEqual([
      "requirements-interview",
      "diagnosing-bugs",
      "verify-completion",
    ]);
    for (const s of starterSkills) {
      expect(skillContentInput.safeParse(s.content).success).toBe(true);
      expect(s.content.origin).toBeUndefined();
      expect(s.content.sourceSkill).toBeUndefined();
      expect(s.content.files).toBeUndefined();
    }
    expect(starterSkills.find((s) => s.content.key === "grill-me")?.content.manualOnly).toBe(true);

    expect(new Set(starterSkills.map((s) => skillCover(s.id))).size).toBe(7);
    const publicDir = resolve(import.meta.dir, "../../../public");
    for (const s of starterSkills) {
      expect(existsSync(resolve(publicDir, skillCover(s.id).slice(1)))).toBe(true);
      expect(skillCover(s.id, "folded-planes")).toBe(libraryCoverURL("folded-planes", "skill"));
    }
    expect(skillCover("custom")).toBe("/art/skills/personal-fallback.webp");
    expect(skillCover("custom", "woven-ribbons")).toBe(libraryCoverURL("woven-ribbons", "skill"));
    expect(existsSync(resolve(publicDir, skillCover("custom").slice(1)))).toBe(true);
  });

  test("hashSkillContent preserves digest across JSONB key reordering", () => {
    const content = skillContentInput.parse({
      ...requirementsInterviewSkill,
      roles: ["build" as const],
    });
    const originalDigest = hashSkillContent(content);
    const reordered = Object.fromEntries(Object.entries(content).reverse());
    const decoded = skillContentInput.parse(reordered);
    expect(decoded).toEqual(content);
    expect(hashSkillContent(decoded)).toBe(originalDigest);
  });
});
