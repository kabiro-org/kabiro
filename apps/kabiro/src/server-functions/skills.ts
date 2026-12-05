import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { libraryCoverInput } from "#domain/conversation/library-covers";
import { skillChoiceInput, skillLibrarySaveInput } from "#domain/conversation/skill-library";
import { type SkillRole, skillRoleInput } from "#domain/conversation/skills";
import { repositorySkillImportInput, skillImportInput, skillShareInput } from "../skills/commands";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getSkillLibrary = createServerFn({ method: "POST", strict: { input: false } })
  .validator((args: [projectID?: string | undefined]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.skills.library(context.actorID, z.uuid().optional().parse(projectID)),
    ),
  );
export const getSkillInvocations = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, role: SkillRole, changeID?: string | undefined]) => args)
  .handler(async ({ data: [projectID, role, changeID] }) =>
    kabiroRead((context) =>
      context.skills.invocations(
        context.actorID,
        z.uuid().parse(projectID),
        skillRoleInput.parse(role),
        z.uuid().optional().parse(changeID),
      ),
    ),
  );
export const previewSkillImport = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillImportInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.previewImport(context.actorID, skillImportInput.parse(input)),
    ),
  );
export const previewRepositorySkill = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof repositorySkillImportInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.previewRepository(context.actorID, repositorySkillImportInput.parse(input)),
    ),
  );
export const saveSkill = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillLibrarySaveInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.save(context.actorID, skillLibrarySaveInput.parse(input)),
    ),
  );
export const saveSkillCover = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof libraryCoverInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.skills.cover(context.actorID, libraryCoverInput.parse(input))),
  );
export const saveSkillChoice = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillChoiceInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.skills.choose(context.actorID, skillChoiceInput.parse(input))),
  );
export const proposeSkillSharing = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillShareInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.skills.propose(context.actorID, skillShareInput.parse(input))),
  );
export const acceptSkillSharing = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.skills.accept(context.actorID, z.uuid().parse(id))),
  );
export const getSkillRevision = createServerFn({ method: "POST" })
  .validator((args: [id: string, projectID?: string | undefined]) => args)
  .handler(async ({ data: [id, projectID] }) =>
    kabiroRead((context) =>
      context.skills.revision(
        context.actorID,
        z.uuid().parse(id),
        z.uuid().optional().parse(projectID),
      ),
    ),
  );
export const checkSkillSourceUpdate = createServerFn({ method: "POST" })
  .validator((args: [id: string, projectID?: string | undefined]) => args)
  .handler(async ({ data: [id, projectID] }) =>
    kabiroRead((context) =>
      context.skills.sourceUpdate(
        context.actorID,
        z.uuid().parse(id),
        z.uuid().optional().parse(projectID),
      ),
    ),
  );
export const setSkillPublication = createServerFn({ method: "POST" })
  .validator((args: [id: string, published: boolean]) => args)
  .handler(async ({ data: [id, published] }) =>
    kabiroWrite((context) =>
      context.skills.setPublication(
        context.actorID,
        z.uuid().parse(id),
        z.boolean().parse(published),
      ),
    ),
  );

registerSharedReads(getSkillLibrary, getSkillInvocations, getSkillRevision);
