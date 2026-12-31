import type { z } from "zod";
import type { createDatabase } from "#db/client";
import type {
  changeAgentHandBackInput,
  changeAgentPromptInput,
  changeAgentRewindInput,
  changeAgentStartInput,
} from "#domain/agent-execution";
import { requireChangeAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentView } from "./contracts";
import type { createAgentController } from "./controller";

export function createAgentService({
  database,
  controller,
}: {
  database: ReturnType<typeof createDatabase>;
  controller: Pick<
    ReturnType<typeof createAgentController>,
    "get" | "start" | "stop" | "prompt" | "takeOver" | "handBack" | "rewind"
  >;
}) {
  const auth = async (userID: string, changeID: string, requireDev = false) => {
    const { access } = await requireChangeAccessIn(database.db, userID, changeID);
    if (requireDev && !access.develop)
      throw new CommandError("forbidden", "Developer access required");
    return access.develop;
  };
  const run = async (
    userID: string,
    changeID: string,
    requireDev: boolean,
    fn: (dev: boolean) => Promise<Awaited<ReturnType<typeof controller.get>>>,
  ): Promise<AgentView> => (await fn(await auth(userID, changeID, requireDev))) as AgentView;
  return {
    get: (
      userID: string,
      changeID: string,
      history = true,
      afterMessageId?: string,
      beforeCursor?: string,
    ) =>
      run(userID, changeID, false, (d) =>
        controller.get(changeID, undefined, history, d, afterMessageId, beforeCursor),
      ),
    start: (userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) =>
      run(userID, changeID, true, () =>
        controller.start(changeID, userID, input.codingReasoning, input.text),
      ),
    stop: (userID: string, changeID: string) =>
      run(userID, changeID, true, () => controller.stop(changeID, true)),
    prompt: (userID: string, changeID: string, input: z.output<typeof changeAgentPromptInput>) =>
      run(userID, changeID, true, () =>
        controller.prompt(changeID, input.text, userID, input.commandId, false),
      ),
    takeOver: (userID: string, changeID: string) =>
      run(userID, changeID, true, () => controller.takeOver(changeID, userID)),
    handBack: (
      userID: string,
      changeID: string,
      input: z.output<typeof changeAgentHandBackInput>,
    ) => run(userID, changeID, true, () => controller.handBack(changeID, userID, input)),
    rewind: (userID: string, changeID: string, input: z.output<typeof changeAgentRewindInput>) =>
      run(userID, changeID, true, () => controller.rewind(changeID, userID, input)),
  };
}
