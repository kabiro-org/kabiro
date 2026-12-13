import { getRequestEvent } from "@solidjs/web";
import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { identityConfigurationWrite } from "#domain/identity";
import {
  projectSetupCreate,
  projectSetupRetry,
  type SetupTask,
  setupInspectionCommand,
  setupTask,
} from "#domain/project";
import { executionPolicyCommand, type UsageSettingsView } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/commands";
import { contractRateCommand } from "../usage/contract-rates";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

const noArgs = (args: never[]) => args;
const idArg = (args: [id: string]) => args;
const uuid = (value: string) => z.uuid().parse(value);

// --- Bootstrap ---

export const getBootstrap = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.readBootstrap()));

export const getModelAvailability = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead(async (context) => ({
      modelRelayConfigured: await context.bootstrap.modelAvailability(),
    })),
  );

// --- Setup ---

export const getSetupDraft = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.setup.draft(context.actorID)));

export const createSetupProject = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectSetupCreate>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.setup.create(context.actorID, projectSetupCreate.parse(input)),
    ),
  );

export const checkSetupProject = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.setup.check(context.actorID, uuid(id))),
  );

export const retrySetupProject = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectSetupRetry>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.setup.retry(context.actorID, projectSetupRetry.parse(input))),
  );

export const resetSetupDraft = createServerFn({ method: "POST" })
  .validator((args: [id: string | null]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.setup.reset(context.actorID, id ? uuid(id) : undefined)),
  );

export const getSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.setup.inspection(context.actorID, uuid(projectID))),
  );

export const startSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof setupInspectionCommand>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) => {
      const command = setupInspectionCommand.parse(input);
      return context.setup.inspect(context.actorID, uuid(projectID), command.id, {
        ...(command.parentID ? { parentID: command.parentID } : {}),
        answers: command.answers,
      });
    }),
  );

export const confirmSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) => context.setup.confirm(context.actorID, uuid(projectID), uuid(id))),
  );

export const stopSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) => context.setup.stop(context.actorID, uuid(projectID), uuid(id))),
  );

export const getSetupReadiness = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.setup.readiness(context.actorID, uuid(projectID))),
  );

export const retrySetupTask = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, task: SetupTask]) => args)
  .handler(async ({ data: [projectID, task] }) =>
    kabiroWrite((context) =>
      context.setup.retryTask(context.actorID, uuid(projectID), setupTask.parse(task)),
    ),
  );

// --- Usage ---

export const getUsage = createServerFn({ method: "POST" })
  .validator((args: [projectID: string | null]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.usage.get(context.actorID, z.uuid().nullable().parse(projectID)),
    ),
  );

export const saveUsage = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string | null, input: z.input<typeof executionPolicyCommand>]) => args,
  )
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite(async (context): Promise<UsageSettingsView> => {
      const target = z.uuid().nullable().parse(projectID);
      const updated = await context.usage.set(
        context.actorID,
        target,
        executionPolicyCommand.parse(input),
      );
      if (updated && typeof updated === "object" && "scopes" in updated) {
        return updated as UsageSettingsView;
      }
      return context.usage.get(context.actorID, target);
    }),
  );

export const getContractPrices = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.usage.rates(context.actorID)));

export const saveContractPrices = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof contractRateCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.usage.setRate(context.actorID, contractRateCommand.parse(input)),
    ),
  );

// --- Access & Identity ---

export const getMCPAuthorization = createServerFn({ method: "POST" })
  .validator((args: [query: string]) => args)
  .handler(async ({ data: [query] }) =>
    kabiroRead((context) => {
      const request = getRequestEvent()?.request;
      if (!request) throw new Error("MCP authorization requires its authenticated request");
      return context.access.mcpAuthorization(request, z.string().max(16384).parse(query));
    }),
  );

export const getSecurityPolicy = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead(async (context) => context.access.policy()));

export const getAuthenticationState = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead(async (context) => {
      const fresh = await context.isFresh();
      const rawFreshUntilMs = (context as { freshUntilMs?: number | null }).freshUntilMs;
      const freshUntilMs =
        fresh && typeof rawFreshUntilMs === "number" && Number.isFinite(rawFreshUntilMs)
          ? rawFreshUntilMs
          : null;
      const state = await context.access.authentication(context.actorID, fresh, freshUntilMs);
      return { ...state, freshUntilMs: state.freshUntilMs ?? freshUntilMs };
    }),
  );

export const getPasswordChangeState = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.access.passwordChange(context.actorID)));

export const changeOwnPassword = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof passwordChangeInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.changePassword(
        context.actorID,
        context.sessionID,
        passwordChangeInput.parse(input),
      );
    }),
  );

export const updateOwnProfile = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ownProfileInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.access.updateOwnProfile(context.actorID, ownProfileInput.parse(input)),
    ),
  );

export const getSignOutDestination = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead(async (context) => context.access.signOutDestination()));

export const endOwnSessions = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroFreshWrite(async (context) => {
      await context.access.endOwnSessions(context.actorID);
    }),
  );

export const getAccounts = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.access.users(context.actorID)));

export const createAccount = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof managedUserInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.access.createUser(context.actorID, managedUserInput.parse(input)),
    ),
  );

export const setAccountAccess = createServerFn({ method: "POST" })
  .validator((args: [userID: string, disabled: boolean]) => args)
  .handler(async ({ data: [userID, disabled] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.setAccountAccess(
        context.actorID,
        uuid(userID),
        z.boolean().parse(disabled),
      );
    }),
  );

export const endAccountSessions = createServerFn({ method: "POST" })
  .validator((args: [userID: string]) => args)
  .handler(async ({ data: [userID] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.endAccountSessions(context.actorID, uuid(userID));
    }),
  );

export const getProjectMembers = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.access.members(context.actorID, uuid(projectID))),
  );

export const saveProjectMember = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof memberInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.access.setMember(context.actorID, uuid(projectID), memberInput.parse(input)),
    ),
  );

export const removeProjectMember = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, userID: string]) => args)
  .handler(async ({ data: [projectID, userID] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.removeMember(context.actorID, uuid(projectID), uuid(userID));
    }),
  );

export const getIdentityConfiguration = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead((context) => context.access.identityConfiguration(context.actorID)),
  );

export const saveIdentityConfiguration = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof identityConfigurationWrite>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.access.saveIdentity(context.actorID, identityConfigurationWrite.parse(input)),
    ),
  );

export const activateIdentityConfiguration = createServerFn({ method: "POST" })
  .validator((args: [commandID: string]) => args)
  .handler(async ({ data: [commandID] }) =>
    kabiroFreshWrite((context) =>
      context.access.activateIdentity(context.actorID, uuid(commandID)),
    ),
  );

const addSSHKeyInput = z.object({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});

export const listSSHKeys = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead(async (context) => {
      if (!context.sshKeys) return [];
      return context.sshKeys.list(context.actorID);
    }),
  );

export const addSSHKey = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof addSSHKeyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite(async (context) => {
      if (!context.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return context.sshKeys.add(context.actorID, addSSHKeyInput.parse(input));
    }),
  );

export const removeSSHKey = createServerFn({ method: "POST" })
  .validator((args: [keyID: string]) => args)
  .handler(async ({ data: [keyID] }) =>
    kabiroFreshWrite(async (context) => {
      if (!context.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return context.sshKeys.remove(context.actorID, uuid(keyID));
    }),
  );

export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead(async (context) => {
      if (!context.sshGateway) return { enabled: false, host: "", port: 2222 };
      return context.sshGateway.publicConfig();
    }),
  );

registerSharedReads(
  getModelAvailability,
  getSetupDraft,
  getSetupInspection,
  getSetupReadiness,
  getUsage,
  getContractPrices,
  getSecurityPolicy,
  getAuthenticationState,
  getAccounts,
  getProjectMembers,
  getIdentityConfiguration,
  listSSHKeys,
  getSSHGatewayInfo,
);
