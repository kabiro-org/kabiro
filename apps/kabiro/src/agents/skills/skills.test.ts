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

const reqSkill = fixtureValue(starterSkills[0]?.content, "requirements starter");

describe("skill library, native input, starters, and content hashing", () => {
  test("scope resolution, availability inheritance, and metadata filters", () => {
    const view: SkillLibraryView = {
      canManageProject: true,
      canManageSystem: true,
      entries: [],
      choices: [],
    };
    expect([
      resolveSkillScope(view, "p1", false, "project"),
      resolveManagementScope(view, "p1", "project"),
      resolveSkillScope(view, "p1", true, "system"),
      resolveManagementScope({ ...view, canManageSystem: false }, "p1", "system"),
      resolveManagementScope({ ...view, canManageProject: false }, "p1", "project"),
    ]).toEqual(["personal", "project", "system", "project", "system"]);

    const entry: SkillLibraryEntry = {
      id: "lib",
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
          description: "Inspect source.",
          instructions: "Read diff.",
          roles: ["build"],
          references: [],
        },
      },
    };
    const ch = (
      scope: LibraryChoice["scope"],
      state: LibraryChoice["state"],
      role: LibraryChoice["role"] = "build",
    ): LibraryChoice => ({ libraryId: entry.id, scope, state, role });
    const filters: SkillFilters = { query: "", owner: "all", role: "all", availability: "all" };

    expect(
      skillAvailability(
        entry,
        [ch("system", "enable"), ch("project", "required"), ch("personal", "disable")],
        "personal",
        "build",
      ),
    ).toMatchObject({ enabled: true, required: true, locked: true });
    const scoped = [ch("system", "disable"), ch("project", "enable"), ch("personal", "disable")];
    expect([
      skillAvailability(entry, scoped, "project", "build").enabled,
      skillAvailability(entry, scoped, "system", "build").enabled,
      skillAvailability(entry, scoped, "personal", "build").enabled,
    ]).toEqual([true, false, false]);

    const bc = [ch("system", "enable", "build")];
    for (const [choices, patch, exp] of [
      [bc, { role: "build" as const }, true],
      [bc, { role: "planning" as const }, false],
      [bc, { query: "CODE REVIEW" }, true],
      [bc, { owner: "personal" as const }, false],
      [bc, { availability: "enabled" as const }, true],
      [bc, { availability: "disabled" as const }, false],
    ] as const)
      expect(
        visibleSkillEntries(
          { entries: [entry], choices: [...choices] } as SkillLibraryView,
          false,
          "personal",
          { ...filters, ...patch },
        ).length === 1,
      ).toBe(exp);
  });

  test("nativeInputSkills, manifest generation, starters, covers, and stable content hashing", () => {
    const mkRev = (id: string, key: string, manualOnly = false): SkillRevision => ({
      id,
      revision: 1,
      content: { ...reqSkill, key, roles: ["build"], manualOnly },
      digest: "a".repeat(64),
    });
    const [req, opt, man] = [
      mkRev("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "required-rule"),
      mkRev("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "optional-guidance"),
      mkRev("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "manual-review", true),
    ];
    expect([
      nativeInputSkills("Do work.", [req, opt], [req.id]),
      nativeInputSkills("Do work.", [man], [man.id]),
      nativeInputSkills("Use /manual-review.", [man], [man.id]),
      nativeInputSkills("Use /required-rule and /manual-review.", [req, opt, man], [req.id]),
      invokedSkills("Please /required-rule now", [req, opt]).map((r) => r.id),
      invokedSkills("Read https://example.test/required-rule", [req, opt]),
    ]).toEqual([
      [{ id: nativeSkillId(req) }],
      [],
      [{ id: nativeSkillId(man) }],
      [{ id: nativeSkillId(req) }, { id: nativeSkillId(man) }],
      [req.id],
      [],
    ]);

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
    const publicDir = resolve(import.meta.dir, "../../../public");
    for (const s of starterSkills) {
      expect([
        skillContentInput.safeParse(s.content).success,
        existsSync(resolve(publicDir, skillCover(s.id).slice(1))),
        skillCover(s.id, "folded-planes"),
      ]).toEqual([true, true, libraryCoverURL("folded-planes", "skill")]);
    }
    expect(existsSync(resolve(publicDir, skillCover("custom").slice(1)))).toBe(true);

    const content = skillContentInput.parse({ ...reqSkill, roles: ["build" as const] });
    expect(
      hashSkillContent(
        skillContentInput.parse(Object.fromEntries(Object.entries(content).reverse())),
      ),
    ).toBe(hashSkillContent(content));
  });
});
