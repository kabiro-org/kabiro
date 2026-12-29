import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  type LibraryChoice,
  type SkillLibraryEntry,
  type SkillRevision,
  skillAvailability,
  skillContentInput,
  skillCover,
} from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { invokedSkills, nativeInputSkills, nativeSkillId, nativeSkillManifest } from "./controller";
import { starterSkills } from "./starters";

const reqSkill = fixtureValue(starterSkills[0]?.content, "requirements starter");

describe("skill library, native input, starters, and content hashing", () => {
  test("availability inheritance across system/project/personal scopes", () => {
    const entry: SkillLibraryEntry = {
      id: "lib",
      scope: "system",
      ownerId: null,
      projectId: null,
      editable: false,
      current: {
        id: "lib",
        revision: 2,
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

    expect(
      skillAvailability(
        entry,
        [ch("system", "enable"), ch("project", "disable"), ch("personal", "inherit")],
        "personal",
        "build",
      ),
    ).toMatchObject({ enabled: false, compatible: true });
    const scoped = [ch("system", "disable"), ch("project", "enable"), ch("personal", "disable")];
    expect([
      skillAvailability(entry, scoped, "project", "build").enabled,
      skillAvailability(entry, scoped, "system", "build").enabled,
      skillAvailability(entry, scoped, "personal", "build").enabled,
    ]).toEqual([true, false, false]);
  });

  test("starters, covers, invocation parsing, and manifest hashing", () => {
    expect(starterSkills.length).toBeGreaterThan(0);
    for (const s of starterSkills) {
      expect(skillContentInput.safeParse(s.content).success).toBe(true);
      expect(existsSync(resolve("apps/kabiro/public", skillCover(s.id).replace(/^\//, "")))).toBe(
        true,
      );
    }
    const rev: SkillRevision = { id: starterSkills[0]?.id ?? "id", revision: 1, content: reqSkill };
    expect(invokedSkills(`Please run /${reqSkill.key} now`, [rev]).map((r) => r.id)).toEqual([
      rev.id,
    ]);
    expect(invokedSkills(`Check https://example.test/${reqSkill.key} first`, [rev])).toEqual([]);
    expect(nativeInputSkills(`/${reqSkill.key}`, [rev])).toEqual([{ id: nativeSkillId(rev) }]);
    expect(() => invokedSkills(`/${reqSkill.key}`, [rev, { ...rev, id: "other" }])).toThrow(
      /matches multiple enabled skills/,
    );
    const manualRev: SkillRevision = {
      ...rev,
      content: { ...reqSkill, manualOnly: true },
    };
    const manifest = nativeSkillManifest([manualRev]);
    const skillMd = manifest.files.find((f) => f.path.endsWith("/SKILL.md"));
    expect(Buffer.from(skillMd?.body ?? "", "base64").toString("utf8")).toContain(
      "disable-model-invocation: true",
    );
  });
});
