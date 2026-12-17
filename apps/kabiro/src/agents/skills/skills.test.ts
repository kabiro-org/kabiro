import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  type LibraryChoice,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRevision,
  skillContentInput,
} from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { CommandError } from "../../shared/command-error";
import {
  type createSkillController,
  createSkillService,
  nativeInputSkills,
  nativeSkillId,
  observedNativeSkillIds,
} from "./controller";
import { hashSkillContent } from "./library-controller";
import {
  resolveManagementScope,
  resolveSkillScope,
  type SkillFilters,
  skillAvailability,
  skillCover,
  skillSummary,
  visibleSkillEntries,
} from "./library-state";
import { starterSkills } from "./starters";

const requirementsInterviewSkill = fixtureValue(starterSkills[0]?.content, "requirements starter");

describe("skill library, gallery, native input, service, chat invocation, and covers", () => {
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

  test("gallery availability inheritance, scope isolation, and metadata filters", () => {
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

  test("nativeInputSkills, observedNativeSkillIds, Skill service gates, chat invocation, and covers", async () => {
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
    const msgs = [
      { id: "answer", type: "assistant", content: [] },
      {
        id: "owned-input",
        type: "user",
        skills: [
          { id: nativeSkillId(req), name: "Required rule", text: req.content.instructions },
          { id: nativeSkillId(opt) },
          { id: nativeSkillId(man), text: " " },
        ],
      },
    ];
    expect(observedNativeSkillIds(msgs, "owned-input", [req.id, opt.id, man.id])).toEqual([req.id]);
    expect(observedNativeSkillIds(msgs, "different-input", [req.id])).toEqual([]);

    const libraryCalls: Array<[string, string | undefined]> = [];
    const expectedLibrary = {
      entries: [],
      choices: [],
      canManageProject: false,
      canManageSystem: false,
    };
    const dtoService = createSkillService(
      {
        getLibrary: async (userId: string, projectId?: string) => {
          libraryCalls.push([userId, projectId]);
          return expectedLibrary;
        },
      } as unknown as ReturnType<typeof createSkillController>,
      { requireProject: async () => {} },
    );
    const libraryUser = crypto.randomUUID();
    const libraryProject = crypto.randomUUID();
    expect(await dtoService.library(libraryUser, libraryProject)).toEqual(expectedLibrary);
    expect(libraryCalls).toEqual([[libraryUser, libraryProject]]);

    let effects = 0;
    const gatedService = createSkillService(
      {
        invocations: async () => effects++,
      } as unknown as ReturnType<typeof createSkillController>,
      {
        requireProject: async () => {
          throw new CommandError("not-found", "Project not found");
        },
      },
    );
    await expect(
      gatedService.invocations(crypto.randomUUID(), crypto.randomUUID(), "planning"),
    ).rejects.toMatchObject({ status: 404 });
    expect(effects).toBe(0);

    let cause: Error = new Error("Choose a package containing a text SKILL.md at its root");
    const importService = createSkillService(
      { library: { preview: async () => Promise.reject(cause) } } as unknown as ReturnType<
        typeof createSkillController
      >,
      { requireProject: async () => {} },
    );
    const importInput = {
      files: [{ path: "README.md", body: "No Skill", encoding: "utf8" as const }],
    };
    await expect(
      importService.previewImport(crypto.randomUUID(), importInput),
    ).rejects.toMatchObject({
      status: 400,
      message: cause.message,
    });
    cause = new CommandError("forbidden", "Account is disabled");
    await expect(importService.previewImport(crypto.randomUUID(), importInput)).rejects.toBe(cause);

    expect(new Set(starterSkills.map((s) => skillCover(s.id))).size).toBe(7);
    for (const s of starterSkills) {
      expect(
        existsSync(resolve(import.meta.dir, "../../../public", skillCover(s.id).slice(1))),
      ).toBe(true);
      expect(skillSummary(s.content).length).toBeLessThan(s.content.description.length);
    }
    expect(skillCover("custom")).toBe("/art/skills/personal-fallback.webp");
    expect(skillCover("imported-code-review")).toBe("/art/skills/personal-fallback.webp");
    expect(
      existsSync(resolve(import.meta.dir, "../../../public", skillCover("custom").slice(1))),
    ).toBe(true);
    expect(
      skillSummary({ key: "code-review", description: "Review our privacy boundary first." }),
    ).toBe("Review our privacy boundary first.");
    expect(skillSummary({ key: "custom", description: "Use our own process." })).toBe(
      "Use our own process.",
    );
  });

  test("encodeSkillContentForStorage preserves metadata and digest across JSONB key reordering", async () => {
    const content = skillContentInput.parse({
      ...requirementsInterviewSkill,
      roles: ["build" as const],
      files: [
        {
          path: "scripts/build.sh",
          body: `#!/bin/sh\n${"echo checking project invariants\n".repeat(40)}`,
          encoding: "utf8" as const,
          executable: true,
        },
      ],
      sourceSkill: `# Source skill\n${"Detailed original guidance.\n".repeat(40)}`,
    });
    const originalDigest = hashSkillContent(content);
    const reordered = Object.fromEntries(Object.entries(content).reverse());
    const decoded = skillContentInput.parse(reordered);
    expect(decoded).toEqual(content);
    expect(hashSkillContent(decoded)).toBe(originalDigest);
  });
});
