import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  LibraryChoice,
  SkillLibraryEntry,
  SkillLibraryView,
} from "#domain/conversation/skill-library";
import { type SkillRevision, skillContentInput } from "#domain/conversation/skills";
import { installSkills } from "../../../../../deploy/opencode-server/install-skills.mjs";
import { memoryPrivateObjects } from "../../../../../test/fixtures/private-objects";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { CommandError } from "../../shared/command-error";
import { isBlobRef } from "../../platform/storage/objects";
import { insertSkillInvocation, skillInvocationQuery } from "./chat-invocation";
import type { createSkillController } from "./controller";
import { skillCover, skillSummary } from "./cover";
import { matchesSkill, type SkillFilters, skillAvailability } from "./gallery-state";
import {
  decodeSkillContentFromStorage,
  encodeSkillContentForStorage,
  hashSkillContent,
} from "./library-controller";
import {
  activeSkillDraft,
  applySkillImportPreview,
  beginSkillLoad,
  closeSkillEditor,
  closeSkillImport,
  discardSkillDraft,
  enterSkillManageMode,
  exitSkillManageMode,
  finishSkillLoad,
  finishSkillMutation,
  initialSkillActivity,
  initialSkillSurface,
  initialSkillViewMode,
  openSkillEditor,
  openSkillImport,
  resolveManagementScope,
  resolveSkillScope,
  selectSkillEntry,
  setSkillManageTarget,
  skillActivityBusy,
  skillActivityLoading,
  skillActivityStatusText,
} from "./library-state";
import {
  nativeInputSkills,
  nativeSkillId,
  nativeSkillManifest,
  observedNativeSkillIds,
} from "./native";
import { requirementsInterviewSkill } from "./reviewed";
import { createSkillService } from "./service";
import { starterSkills } from "./starters";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function packageManifest() {
  return nativeSkillManifest([
    {
      id: crypto.randomUUID(),
      revision: 1,
      content: {
        ...requirementsInterviewSkill,
        files: [
          { path: "assets/logo.bin", body: "AAECAw==", encoding: "base64" },
          {
            path: "scripts/check.sh",
            body: "#!/bin/sh\nprintf 'owned skill\\n'\n",
            encoding: "utf8",
            executable: true,
          },
        ],
      },
      digest: "a".repeat(64),
      published: true,
    },
  ]);
}

async function unseal(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  await chmod(path, 0o755);
  for (const name of await readdir(path)) await unseal(join(path, name));
}

async function withStorage(
  run: (root: string, manifest: ReturnType<typeof nativeSkillManifest>) => Promise<void>,
) {
  const own = await mkdtemp(join(tmpdir(), "kabiro-skills-proof-"));
  try {
    await run(join(own, "admitted"), packageManifest());
  } finally {
    await unseal(own);
    await rm(own, { recursive: true, force: true });
  }
}

describe("native skill installer", () => {
  test("seals read-only files/executables, is idempotent, and rejects replacement, corruption, bad parents, and symlinks", async () => {
    await withStorage(async (root, manifest) => {
      await installSkills(manifest, root);
      await installSkills(manifest, root);
      expect((await lstat(root)).mode & 0o7777).toBe(0o555);
      const metadata = join(root, ".manifest.json");
      expect((await lstat(metadata)).mode & 0o7777).toBe(0o444);
      expect(JSON.parse(await readFile(metadata, "utf8"))).toEqual(manifest);
      for (const file of manifest.files) {
        const target = join(root, file.path);
        const info = await lstat(target);
        expect({ uid: info.uid, gid: info.gid, links: info.nlink }).toEqual({
          uid: fixtureValue(process.getuid?.(), "UID"),
          gid: fixtureValue(process.getgid?.(), "GID"),
          links: 1,
        });
        expect(info.mode & 0o7777).toBe(file.executable ? 0o555 : 0o444);
        expect(await readFile(target)).toEqual(Buffer.from(file.body, "base64"));
      }
      const firstFile = join(root, fixtureValue(manifest.files[0], "f0").path);
      expect(await readFile(firstFile, "utf8")).toContain(requirementsInterviewSkill.instructions);
      await expect(installSkills(nativeSkillManifest([]), root)).rejects.toThrow("another");
      await chmod(firstFile, 0o644);
      await writeFile(firstFile, "changed");
      await expect(installSkills(manifest, root)).rejects.toThrow("changed");
      const sym = join(root, "..", "link");
      await symlink(root, sym);
      await expect(installSkills(manifest, sym)).rejects.toThrow("regular directory");
      await chmod(root, 0o755);
      await rm(metadata);
      await expect(installSkills(manifest, root)).rejects.toThrow();
    });

    await withStorage(async (root, manifest) => {
      const parent = join(root, "..");
      await chmod(parent, 0o777);
      await expect(installSkills(manifest, root)).rejects.toThrow("permissions");
      expect((await lstat(parent)).mode & 0o777).toBe(0o777);
      expect(await readdir(parent)).toEqual([]);
      await chmod(parent, 0o700);
      const alias = join(parent, "alias");
      await symlink(parent, alias);
      await expect(installSkills(manifest, join(alias, "admitted"))).rejects.toThrow(
        "regular directory",
      );
      expect(await readdir(parent)).toEqual(["alias"]);
    });
  });

  test.each([
    "manifest-symlink",
    "file-symlink",
    "manifest-hardlink",
    "file-hardlink",
    "writable-root",
    "writable-directory",
    "writable-file",
    "writable-manifest",
    "executable-bit",
    "manifest-files",
    "extra-directory",
  ] as const)("refuses retained %s without repairing it", async (mutation) => {
    await withStorage(async (root, manifest) => {
      await installSkills(manifest, root);
      const file = fixtureValue(
        manifest.files.find((e) => e.executable),
        "exec",
      );
      const target = join(root, file.path);
      const metadata = join(root, ".manifest.json");
      if (mutation.endsWith("-symlink") || mutation.endsWith("-hardlink")) {
        const selected = mutation.startsWith("manifest") ? metadata : target;
        const copy = join(root, "..", "replacement");
        await writeFile(copy, await readFile(selected), { mode: 0o444 });
        await chmod(join(selected, ".."), 0o755);
        await rm(selected);
        if (mutation.endsWith("-symlink")) await symlink(copy, selected);
        else await link(copy, selected);
        await chmod(join(selected, ".."), 0o555);
      } else if (mutation === "writable-root") await chmod(root, 0o755);
      else if (mutation === "writable-directory") await chmod(join(target, ".."), 0o755);
      else if (mutation === "writable-file") await chmod(target, 0o755);
      else if (mutation === "writable-manifest") await chmod(metadata, 0o644);
      else if (mutation === "executable-bit") await chmod(target, 0o444);
      else if (mutation === "extra-directory") {
        await chmod(root, 0o755);
        await mkdir(join(root, "unadmitted"), { mode: 0o555 });
        await chmod(root, 0o555);
      } else {
        await chmod(metadata, 0o644);
        await writeFile(metadata, JSON.stringify({ ...manifest, files: [] }));
        await chmod(metadata, 0o444);
      }
      await expect(installSkills(manifest, root)).rejects.toThrow();
    });
  });

  test.each(["traversal", "duplicate", "file-digest", "manifest-digest", "file-count"] as const)(
    "validates %s before writing",
    async (invalid) => {
      await withStorage(async (root, manifest) => {
        const file = fixtureValue(manifest.files[0], "f0");
        if (invalid === "traversal") file.path = file.path.replace("SKILL.md", "../escaped");
        else if (invalid === "duplicate") manifest.files.push(file);
        else if (invalid === "file-digest") file.body = Buffer.from("changed").toString("base64");
        else if (invalid === "file-count")
          manifest.files = Array.from({ length: 1101 }, () => file);
        manifest.digest =
          invalid === "manifest-digest" ? "a".repeat(64) : sha256(JSON.stringify(manifest.files));
        await expect(installSkills(manifest, root)).rejects.toThrow("Invalid admitted skill");
        expect(await readdir(join(root, ".."))).toEqual([]);
      });
    },
  );
});

describe("skill library, gallery, native input, service, chat invocation, and covers", () => {
  test("library surface, view mode, and activity state machines", () => {
    const rev: SkillRevision = {
      id: "rev-1",
      revision: 1,
      digest: "digest-1",
      published: true,
      content: {
        key: "test-skill",
        name: "Test skill",
        description: "Description",
        instructions: "Instructions",
        roles: ["planning", "build"],
        references: [],
      },
    };
    const entry: SkillLibraryEntry = {
      id: "lib-1",
      scope: "personal",
      ownerId: "user-1",
      projectId: null,
      cover: null,
      editable: true,
      revisions: [rev],
    };

    const opened = openSkillEditor(selectSkillEntry(initialSkillSurface(), entry.id), entry);
    expect(opened.kind).toBe("editor");
    expect(opened.selectedId).toBe(entry.id);
    const draftRef = activeSkillDraft(opened);
    expect(draftRef?.entry?.id).toBe(entry.id);
    const closed = closeSkillEditor(opened);
    expect(closed.kind).toBe("browser");
    expect(activeSkillDraft(closed)).toBe(draftRef);
    expect(openSkillImport(closed)).toBe(closed);
    const resumed = openSkillEditor(closed);
    expect(resumed.kind).toBe("editor");
    expect(activeSkillDraft(resumed)).toBe(draftRef);
    const discarded = discardSkillDraft(resumed);
    expect(discarded.kind).toBe("browser");
    expect(activeSkillDraft(discarded)).toBeUndefined();

    const importing = openSkillImport(discarded);
    expect(importing.kind).toBe("import");
    const previewed = applySkillImportPreview(importing, {
      content: rev.content,
      warnings: ["Check references"],
    });
    expect(previewed.kind).toBe("editor");
    expect(activeSkillDraft(previewed)?.warnings).toEqual(["Check references"]);
    expect(closeSkillImport(importing).kind).toBe("browser");

    const view: SkillLibraryView = {
      canManageProject: true,
      canManageSystem: true,
      entries: [],
      choices: [],
      sharedVersions: [],
    };
    const browse = initialSkillViewMode();
    expect(resolveSkillScope(view, "proj-1", browse)).toBe("personal");
    const manage = enterSkillManageMode(browse);
    expect(manage.kind).toBe("manage");
    expect(resolveManagementScope(view, "proj-1", manage)).toBe("project");
    const sysManage = setSkillManageTarget(manage, "system");
    expect(resolveSkillScope(view, "proj-1", sysManage)).toBe("system");
    const exited = exitSkillManageMode(sysManage);
    expect(exited).toEqual({ kind: "browse", lastTarget: "system" });
    expect(resolveManagementScope(view, "proj-1", enterSkillManageMode(exited))).toBe("system");

    const loading = beginSkillLoad(initialSkillActivity());
    expect(skillActivityLoading(loading)).toBe(true);
    expect(skillActivityBusy(loading)).toBe(false);
    expect(skillActivityStatusText(loading)).toBe("Loading skills…");
    expect(finishSkillLoad(loading).kind).toBe("idle");
    const refreshing = beginSkillLoad({
      kind: "saving",
      refreshing: false,
      status: "Saved",
      error: "",
    });
    expect(skillActivityBusy(refreshing)).toBe(true);
    expect(skillActivityLoading(refreshing)).toBe(true);
    expect(skillActivityStatusText(refreshing)).toBe("Saving…");
    const doneRefresh = finishSkillLoad(refreshing);
    expect(skillActivityBusy(doneRefresh)).toBe(true);
    expect(skillActivityLoading(doneRefresh)).toBe(false);
    expect(finishSkillMutation(doneRefresh)).toEqual({ kind: "idle", status: "Saved", error: "" });
  });

  test("gallery availability inheritance, scope isolation, and metadata filters", () => {
    const mkRev = (id: string, num: number, roles: Array<"planning" | "build">) => ({
      id,
      revision: num,
      digest: "a".repeat(64),
      published: true,
      content: {
        key: "review-code",
        name: `Code review v${num}`,
        description: "Inspect changed source before delivery.",
        instructions: "Read the diff.",
        roles,
        references: [],
      },
    });
    const entry: SkillLibraryEntry = {
      id: "library",
      scope: "system",
      ownerId: null,
      projectId: null,
      editable: false,
      revisions: [mkRev("new", 2, ["build"]), mkRev("old", 1, ["planning", "build"])],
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
      revisionId: "old",
      version: 1,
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
      locked: true,
      label: "Required by Project",
      updateAvailable: true,
    });
    expect(
      skillAvailability(
        entry,
        [choice("system", "enable"), choice("project", "required"), choice("personal", "disable")],
        "personal",
        "build",
      ).revision?.id,
    ).toBe("old");

    const scoped = [
      choice("system", "disable"),
      choice("project", "enable"),
      choice("personal", "disable"),
    ];
    expect(skillAvailability(entry, scoped, "project", "build").enabled).toBe(true);
    expect(skillAvailability(entry, scoped, "system", "build").enabled).toBe(false);
    expect(skillAvailability(entry, scoped, "personal", "build").enabled).toBe(false);
    expect(skillAvailability(entry, [], "personal", "build").label).toBe("Off");
    expect(
      skillAvailability(entry, [choice("personal", "disable")], "personal", "build"),
    ).toMatchObject({
      enabled: false,
      label: "Off · Your choice",
      updateAvailable: true,
    });

    const planChoices = [choice("system", "enable", "planning")];
    for (const [choices, patch, expected] of [
      [planChoices, { role: "planning" as const }, true],
      [[], { role: "planning" as const }, false],
      [planChoices, { query: " V1 " }, true],
      [planChoices, { query: "review-code" }, true],
      [planChoices, { owner: "personal" as const }, false],
      [planChoices, { availability: "updates" as const }, true],
      [planChoices, { availability: "enabled" as const }, true],
      [planChoices, { availability: "disabled" as const }, false],
    ] as const) {
      expect(matchesSkill(entry, [...choices], "personal", { ...filters, ...patch })).toBe(
        expected,
      );
    }
  });

  test("nativeInputSkills, observedNativeSkillIds, Skill service gates, chat invocation, and covers", async () => {
    const mkRev = (id: string, key: string, manualOnly = false): SkillRevision => ({
      id,
      revision: 1,
      content: { ...requirementsInterviewSkill, key, roles: ["build"], manualOnly },
      digest: "a".repeat(64),
      published: true,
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

    const choices = Object.assign([], { count: 0, command: "SELECT", statement: "private SQL" });
    const dtoService = createSkillService(
      {
        getLibrary: async () => ({
          sharedVersions: [],
          entries: [],
          choices,
          canManageProject: false,
          canManageSystem: false,
          privateField: "not a DTO",
        }),
      } as unknown as ReturnType<typeof createSkillController>,
      { requireProject: async () => {}, requireSystemManager: async () => {} },
    );
    const dto = await dtoService.library(crypto.randomUUID());
    expect(dto.choices).toEqual([]);
    expect(Object.keys(dto.choices)).toEqual([]);
    expect(JSON.stringify(dto)).not.toMatch(/SELECT|private/);

    let effects = 0;
    const gatedService = createSkillService(
      {
        invocations: async () => effects++,
        setPublication: async () => effects++,
      } as unknown as ReturnType<typeof createSkillController>,
      {
        requireProject: async () => {
          throw new CommandError("not-found", "Project not found");
        },
        requireSystemManager: async () => {
          throw new CommandError("forbidden", "Manager required");
        },
      },
    );
    await expect(
      gatedService.invocations(crypto.randomUUID(), crypto.randomUUID(), "planning"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      gatedService.setPublication(crypto.randomUUID(), crypto.randomUUID(), false),
    ).rejects.toMatchObject({ status: 403 });
    expect(effects).toBe(0);

    let cause: Error = new Error("Choose a package containing a text SKILL.md at its root");
    const importService = createSkillService(
      { library: { preview: async () => Promise.reject(cause) } } as unknown as ReturnType<
        typeof createSkillController
      >,
      { requireProject: async () => {}, requireSystemManager: async () => {} },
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

    expect(skillInvocationQuery("/", 1)).toBe("");
    expect(skillInvocationQuery("Please /rev", 11)).toBe("rev");
    expect(skillInvocationQuery("Please /rev later", 11)).toBe("rev");
    for (const [text, start, end] of [
      ["/review-ui ", 11, undefined],
      ["https://", 8, undefined],
      ["src/view", 8, undefined],
      ["/rev", 0, 4],
    ] as const)
      expect(skillInvocationQuery(text, start, end)).toBeNull();
    expect(insertSkillInvocation("Inspect this", 12, 12, "review-ui")).toEqual({
      text: "Inspect this /review-ui ",
      cursor: 24,
    });
    expect(insertSkillInvocation("Use /rev please", 8, 8, "review-ui")).toEqual({
      text: "Use /review-ui  please",
      cursor: 15,
    });
    expect(insertSkillInvocation("Replace this selection.", 8, 12, "review-ui")).toEqual({
      text: "Replace /review-ui  selection.",
      cursor: 19,
    });
    const refText = "Read [reference](/api/attachments/owned) first.";
    expect(insertSkillInvocation(refText, 0, 0, "reference-review").text).toBe(
      `/reference-review ${refText}`,
    );
    expect(() => insertSkillInvocation("", 0, 0, "../shell")).toThrow("Invalid Skill");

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

  test("encodeSkillContentForStorage offloads files and sourceSkill to S3 while keeping metadata inline", async () => {
    const objects = memoryPrivateObjects();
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
    const stored = await encodeSkillContentForStorage(content, { objects });

    expect(stored["key"]).toBe(content.key);
    expect(stored["name"]).toBe(content.name);
    expect(stored["description"]).toBe(content.description);
    expect(stored["roles"]).toEqual(content.roles);
    expect(stored["instructions"]).toBe(content.instructions);
    expect(isBlobRef(stored["files"])).toBe(true);
    expect(isBlobRef(stored["sourceSkill"])).toBe(true);

    // Simulate PostgreSQL jsonb key reordering on read-back.
    const reordered = Object.fromEntries(Object.entries(stored).reverse());
    const decoded = await decodeSkillContentFromStorage(reordered, { objects });
    expect(decoded).toEqual(content);
    expect(hashSkillContent(decoded)).toBe(originalDigest);
  });
});
