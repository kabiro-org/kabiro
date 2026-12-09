import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { knowledgeEditInput } from "#domain/knowledge/knowledge";
import {
  knowledgePageIconInput,
  moveKnowledgePageInput,
  planningKnowledgeOutlineQueryInput,
  planningKnowledgePageQueryInput,
} from "../../planning/board/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => {
      const parsed = planningKnowledgeOutlineQueryInput.parse({ projectId: projectID });
      return context.planning.listKnowledgeOutline(context.actorID, parsed.projectId);
    }),
  );

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, pageID: string]) => args)
  .handler(async ({ data: [projectID, pageID] }) =>
    kabiroRead((context) => {
      const parsed = planningKnowledgePageQueryInput.parse({
        projectId: projectID,
        pageId: pageID,
      });
      return context.planning.getKnowledgePage(context.actorID, parsed.projectId, parsed.pageId);
    }),
  );

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveKnowledgePageInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.moveKnowledgePage(context.actorID, moveKnowledgePageInput.parse(input)),
    ),
  );

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof knowledgePageIconInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.setKnowledgePageIcon(context.actorID, knowledgePageIconInput.parse(input)),
    ),
  );

export const getKnowledgeGeneration = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.knowledge.generation(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const generateKnowledge = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.knowledge.generate(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const saveKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, input: z.input<typeof knowledgeEditInput>]) => args)
  .handler(async ({ data: [pageID, input] }) =>
    kabiroWrite((context) =>
      context.knowledge.save(
        context.actorID,
        z.uuid().parse(pageID),
        knowledgeEditInput.parse(input),
      ),
    ),
  );
export const archiveKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [pageID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.knowledge.archive(
        context.actorID,
        z.uuid().parse(pageID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );
export const restoreKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [pageID: string, revisionID: string, expectedVersion: number]) => args)
  .handler(async ({ data: [pageID, revisionID, expectedVersion] }) =>
    kabiroWrite((context) =>
      context.knowledge.restore(
        context.actorID,
        z.uuid().parse(pageID),
        z.uuid().parse(revisionID),
        z.number().int().positive().parse(expectedVersion),
      ),
    ),
  );
export const getKnowledgeSources = createServerFn({ method: "POST" })
  .validator((args: [pageID: string]) => args)
  .handler(async ({ data: [pageID] }) =>
    kabiroRead((context) => context.knowledge.sources(context.actorID, z.uuid().parse(pageID))),
  );
export const getKnowledgeHistory = createServerFn({ method: "POST" })
  .validator((args: [pageID: string]) => args)
  .handler(async ({ data: [pageID] }) =>
    kabiroRead((context) => context.knowledge.history(context.actorID, z.uuid().parse(pageID))),
  );
export const searchKnowledge = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, query: string]) => args)
  .handler(async ({ data: [projectID, query] }) =>
    kabiroRead((context) =>
      context.knowledge.search(context.actorID, z.uuid().parse(projectID), z.string().parse(query)),
    ),
  );
export const getRepositoryDocuments = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.knowledge.documents(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const getRepositoryDocument = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, path: string]) => args)
  .handler(async ({ data: [projectID, path] }) =>
    kabiroRead((context) =>
      context.knowledge.document(
        context.actorID,
        z.uuid().parse(projectID),
        z.string().min(1).parse(path),
      ),
    ),
  );

registerSharedReads(
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getKnowledgeGeneration,
  getKnowledgeSources,
  getKnowledgeHistory,
  searchKnowledge,
  getRepositoryDocuments,
  getRepositoryDocument,
);
