import type { Accessor } from "solid-js";
import type { LibraryCoverKey } from "#domain/conversation/library-covers";
import type { SkillLibraryEntry, SkillLibraryView } from "#domain/conversation/skill-library";
import { serverCall } from "../server-functions/result";
import {
  checkSkillSourceUpdate,
  saveSkillChoice,
  saveSkillCover,
} from "../server-functions/skills";
import type { ChooseSkill } from "./choice-controls";
import { skillAvailability } from "./gallery-state";
import { openSkillSourceUpdateEditor, type SkillSurfaceState } from "./library-state";

export function createSkillLibraryCommands(options: {
  projectId: Accessor<string | undefined>;
  view: Accessor<SkillLibraryView | undefined>;
  hasDraft: Accessor<boolean>;
  mutate: (action: () => Promise<unknown>, message: string) => Promise<boolean>;
  onOpenSourceUpdate: (updater: (surface: SkillSurfaceState) => SkillSurfaceState) => void;
  onFocusEditor: () => void;
}) {
  const choose: ChooseSkill = (entry, target, selectedRole, state, revisionId) => {
    const current = skillAvailability(entry, options.view()?.choices ?? [], target, selectedRole);
    const selectedRevision = revisionId ?? current.revision?.id;
    const projectId = options.projectId();
    void options.mutate(
      () =>
        serverCall(
          saveSkillChoice({
            data: [
              {
                libraryId: entry.id,
                scope: target,
                ...(projectId ? { projectId } : {}),
                role: selectedRole,
                state,
                ...(selectedRevision ? { revisionId: selectedRevision } : {}),
                expectedVersion: current.own?.version ?? 0,
              },
            ],
          }),
        ),
      target === "personal"
        ? "Choice saved for your new work in this Project"
        : `Default saved for new ${target === "system" ? "Kabiro" : "Project"} work`,
    );
  };

  function checkSource(entry: SkillLibraryEntry) {
    if (options.hasDraft()) return;
    const projectId = options.projectId();
    void options.mutate(async () => {
      const revision = entry.revisions[0];
      if (!revision) return;
      const result = await serverCall(
        projectId
          ? checkSkillSourceUpdate({ data: [revision.id, projectId] })
          : checkSkillSourceUpdate({ data: [revision.id] }),
      );
      if (result.current) return "The pinned source is current";
      options.onOpenSourceUpdate((current) =>
        openSkillSourceUpdateEditor(
          current,
          entry,
          { ...result.content, key: revision.content.key, name: revision.content.name },
          [
            ...result.warnings,
            "A newer pinned source is available. Compare it with the saved version under Files, source & options. Kabiro adaptations and your edits are not merged automatically.",
          ],
        ),
      );
      options.onFocusEditor();
    }, "Source check complete");
  }

  function saveCover(libraryId: string, key: LibraryCoverKey, expectedVersion: number) {
    return options.mutate(
      () => serverCall(saveSkillCover({ data: [{ libraryId, key, expectedVersion }] })),
      "Cover saved.",
    );
  }

  return { choose, checkSource, saveCover };
}
