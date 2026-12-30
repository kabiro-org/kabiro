import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type SkillRevision, skillContentInput, skillCover } from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { invokedSkills, nativeInputSkills, nativeSkillId, nativeSkillManifest } from "./controller";
import { starterSkills } from "./starters";

const reqSkill = fixtureValue(starterSkills[0]?.content, "requirements starter");

describe("skill library, native input, starters, and content hashing", () => {
  test("starters, covers, invocation parsing, and manifest hashing", () => {
    expect(starterSkills.filter((s) => s.enabled).map((s) => s.content.key)).toEqual([
      "requirements-interview",
      "diagnosing-bugs",
      "verify-completion",
    ]);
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
