import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  changeAgentPromptInput,
  changeAgentResumeInput,
  changeAgentStartInput,
} from "#domain/conversation/agent-turn";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getAgentView = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, history?: boolean]) => args)
  .handler(async ({ data: [changeID, history = true] }) =>
    kabiroRead((context) =>
      context.agent.get(context.actorID, z.uuid().parse(changeID), z.boolean().parse(history)),
    ),
  );
export const getAgentActivity = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) =>
      context.agent.activity(
        context.actorID,
        z.uuid().parse(changeID),
        context.signal,
        context.assertSession,
      ),
    ),
  );
export const startCoding = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentStartInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.start(
        context.actorID,
        z.uuid().parse(changeID),
        changeAgentStartInput.parse(input),
      ),
    ),
  );
export const resumeCoding = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentResumeInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.resume(
        context.actorID,
        z.uuid().parse(changeID),
        changeAgentResumeInput.parse(input),
      ),
    ),
  );
export const stopCoding = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.agent.stop(context.actorID, z.uuid().parse(changeID))),
  );
export const sendCodingPrompt = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentPromptInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.prompt(
        context.actorID,
        z.uuid().parse(changeID),
        changeAgentPromptInput.parse(input),
      ),
    ),
  );
export const requestCodingChanges = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentPromptInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.requestChanges(
        context.actorID,
        z.uuid().parse(changeID),
        changeAgentPromptInput.parse(input),
      ),
    ),
  );

registerSharedReads(getAgentView);
