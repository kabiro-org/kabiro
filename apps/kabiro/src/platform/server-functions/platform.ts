import { createServerFn } from "@tanstack/solid-start";
import { getRequest } from "@tanstack/solid-start/server";
import { z } from "zod";
import { projectSetupCreate, setupTask } from "#domain/project";
import { executionPolicyCommand, type UsageSettingsView, usageMonth } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/contracts";
import {
  authMiddleware,
  idAnd,
  idArg,
  noArgs,
  twoIdArgs,
  withActor,
  writeMiddleware,
  zodArgs,
} from "./context";

// --- Bootstrap ---

const bootstrapArgs = z.union([z.tuple([]), z.tuple([z.string().max(2048)])]);

export const getBootstrap = createServerFn({ method: "POST" })
  .validator((args: never[] | [string]): [] | [string] => bootstrapArgs.parse(args))
  .handler(({ data: [pathname], context: { kabiro } }) =>
    kabiro.readBootstrap(pathname !== undefined ? { pathname } : undefined),
  );

export const getModelAvailability = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) => ({
    modelRelayConfigured: await kabiro.bootstrap.modelAvailability(),
  }));

// --- Setup ---

export const createSetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(projectSetupCreate))
  .handler(withActor((kabiro, actor, args) => kabiro.setup.controller.create(actor, ...args)));

export const getSetupInspection = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.setup.inspection.view(...args, actor)));

export const startSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.setup.inspection.start(...args, actor)));

export const proposeProjectSetup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.setup.inspection.propose(...args, actor)));

const setupCommitInput = z.strictObject({
  mode: z.enum(["main", "pr"]),
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(200), content: z.string().max(64_000) }))
    .max(6)
    .optional(),
});

export const commitProjectSetup = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(setupCommitInput))
  .handler(
    withActor((kabiro, actor, [projectID, input]) =>
      kabiro.setup.inspection.commitProposal(projectID, actor, input),
    ),
  );

export const getSetupReadiness = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.setup.readiness.status(...args, actor)));

export const retrySetupTask = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(setupTask))
  .handler(withActor((kabiro, actor, args) => kabiro.setup.readiness.retryTask(actor, ...args)));

// --- Usage ---

export const getUsage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(zodArgs(z.uuid().nullable(), usageMonth.nullable().optional()))
  .handler(
    withActor((kabiro, actor, [projectID, month]) =>
      kabiro.usage.get(actor, projectID, month ?? undefined),
    ),
  );

export const saveUsage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid().nullable(), executionPolicyCommand))
  .handler(
    withActor(async (kabiro, actor, [projectID, input]): Promise<UsageSettingsView> => {
      const updated = await kabiro.usage.set(actor, projectID, input);
      if (updated && typeof updated === "object" && "scopes" in updated) {
        return updated as UsageSettingsView;
      }
      return kabiro.usage.get(actor, projectID);
    }),
  );

// --- Access & Identity ---

export const getMCPAuthorization = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(zodArgs(z.string().max(16384)))
  .handler(({ data: [query], context: { kabiro } }) => {
    const request = getRequest();
    if (!request) throw new Error("MCP authorization requires its authenticated request");
    return kabiro.access.mcpAuthorization(request, query);
  });

export const getSecurityPolicy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.policy());

export const getPasswordChangeState = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.access.passwordChange(actor)));

export const changeOwnPassword = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(passwordChangeInput))
  .handler(
    withActor((kabiro, actor, [input]) =>
      kabiro.access.changePassword(actor, kabiro.sessionID, input),
    ),
  );

export const updateOwnProfile = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ownProfileInput))
  .handler(withActor((kabiro, actor, args) => kabiro.access.updateOwnProfile(actor, ...args)));

export const getSignOutDestination = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.signOutDestination());

export const endOwnSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.access.endOwnSessions(actor)));

export const getAccounts = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.access.users(actor)));

export const createAccount = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(managedUserInput))
  .handler(withActor((kabiro, actor, args) => kabiro.access.createUser(actor, ...args)));

export const setAccountAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(z.boolean()))
  .handler(withActor((kabiro, actor, args) => kabiro.access.setAccountAccess(actor, ...args)));

export const endAccountSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.access.endAccountSessions(actor, ...args)));

export const getProjectMembers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.access.members(actor, ...args)));

export const saveProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(memberInput))
  .handler(withActor((kabiro, actor, args) => kabiro.access.setMember(actor, ...args)));

export const removeProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(withActor((kabiro, actor, args) => kabiro.access.removeMember(actor, ...args)));

const addSSHKeyInput = z.object({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});

export const listSSHKeys = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor(async (kabiro, actor) => (kabiro.sshKeys ? kabiro.sshKeys.list(actor) : [])));

export const addSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(addSSHKeyInput))
  .handler(
    withActor(async (kabiro, actor, args) => {
      if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return kabiro.sshKeys.add(actor, ...args);
    }),
  );

export const removeSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(
    withActor(async (kabiro, actor, args) => {
      if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return kabiro.sshKeys.remove(actor, ...args);
    }),
  );

export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) =>
    kabiro.sshGateway ? kabiro.sshGateway.publicConfig() : { enabled: false, host: "", port: 2222 },
  );
