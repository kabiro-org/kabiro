import { getRequestEvent } from "@solidjs/web";
import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { identityConfigurationWrite } from "#domain/identity";
import {
  projectSetupCreate,
  projectSetupRetry,
  setupInspectionCommand,
  setupTask,
} from "#domain/project";
import {
  executionPolicyCommand,
  spendingCapOverrideCommand,
  type UsageSettingsView,
  usageExportCommand,
  usageMonth,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/commands";
import { contractRateCommand } from "../usage/contract-rates";
import {
  freshWriteMiddleware,
  idArg,
  noArgs,
  twoIdArgs,
  writeMiddleware,
  zodArgs,
} from "./context";
import { registerSharedReads } from "./shared-reads";

// --- Bootstrap ---

export const getBootstrap = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.readBootstrap());

export const getModelAvailability = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) => ({
    modelRelayConfigured: await kabiro.bootstrap.modelAvailability(),
  }));

// --- Setup ---

export const getSetupDraft = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.setup.draft(kabiro.actorID));

export const createSetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(projectSetupCreate))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.setup.create(kabiro.actorID, input));

export const checkSetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [id], context: { kabiro } }) => kabiro.setup.check(kabiro.actorID, id));

export const retrySetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(projectSetupRetry))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.setup.retry(kabiro.actorID, input));

export const resetSetupDraft = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid().nullable()))
  .handler(({ data: [id], context: { kabiro } }) =>
    kabiro.setup.reset(kabiro.actorID, id ?? undefined),
  );

export const getSetupInspection = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.setup.inspection(kabiro.actorID, projectID),
  );

export const startSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), setupInspectionCommand))
  .handler(({ data: [projectID, command], context: { kabiro } }) =>
    kabiro.setup.inspect(kabiro.actorID, projectID, command.id, {
      ...(command.parentID ? { parentID: command.parentID } : {}),
      answers: command.answers,
    }),
  );

export const confirmSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, id], context: { kabiro } }) =>
    kabiro.setup.confirm(kabiro.actorID, projectID, id),
  );

export const stopSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, id], context: { kabiro } }) =>
    kabiro.setup.stop(kabiro.actorID, projectID, id),
  );

export const getSetupReadiness = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.setup.readiness(kabiro.actorID, projectID),
  );

export const retrySetupTask = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), setupTask))
  .handler(({ data: [projectID, task], context: { kabiro } }) =>
    kabiro.setup.retryTask(kabiro.actorID, projectID, task),
  );

// --- Usage ---

export const getUsage = createServerFn({ method: "POST" })
  .validator(zodArgs(z.uuid().nullable(), usageMonth.nullable().optional()))
  .handler(({ data: [projectID, month], context: { kabiro } }) =>
    kabiro.usage.get(kabiro.actorID, projectID, month ?? undefined),
  );

export const saveUsage = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid().nullable(), executionPolicyCommand))
  .handler(
    async ({ data: [projectID, input], context: { kabiro } }): Promise<UsageSettingsView> => {
      const updated = await kabiro.usage.set(kabiro.actorID, projectID, input);
      if (updated && typeof updated === "object" && "scopes" in updated) {
        return updated as UsageSettingsView;
      }
      return kabiro.usage.get(kabiro.actorID, projectID);
    },
  );

export const saveMemberSpendingCap = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid().nullable(), spendingCapOverrideCommand))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.usage.setMemberCap(kabiro.actorID, projectID, input),
  );

export const exportUsage = createServerFn({ method: "POST" })
  .validator(zodArgs(usageExportCommand))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.usage.export(kabiro.actorID, input));

export const getSpendingStatus = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.usage.status(kabiro.actorID, projectID),
  );

export const getContractPrices = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.usage.rates(kabiro.actorID));

export const saveContractPrices = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(contractRateCommand))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.usage.setRate(kabiro.actorID, input));

// --- Access & Identity ---

export const getMCPAuthorization = createServerFn({ method: "POST" })
  .validator(zodArgs(z.string().max(16384)))
  .handler(({ data: [query], context: { kabiro } }) => {
    const request = getRequestEvent()?.request;
    if (!request) throw new Error("MCP authorization requires its authenticated request");
    return kabiro.access.mcpAuthorization(request, query);
  });

export const getSecurityPolicy = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.policy());

export const getAuthenticationState = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) => {
    const fresh = await kabiro.isFresh();
    const rawFreshUntilMs = kabiro.freshUntilMs;
    const freshUntilMs =
      fresh && typeof rawFreshUntilMs === "number" && Number.isFinite(rawFreshUntilMs)
        ? rawFreshUntilMs
        : null;
    const state = await kabiro.access.authentication(kabiro.actorID, fresh, freshUntilMs);
    return { ...state, freshUntilMs: state.freshUntilMs ?? freshUntilMs };
  });

export const getPasswordChangeState = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.passwordChange(kabiro.actorID));

export const changeOwnPassword = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(passwordChangeInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.access.changePassword(kabiro.actorID, kabiro.sessionID, input),
  );

export const updateOwnProfile = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(ownProfileInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.access.updateOwnProfile(kabiro.actorID, input),
  );

export const getSignOutDestination = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.signOutDestination());

export const endOwnSessions = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.endOwnSessions(kabiro.actorID));

export const getAccounts = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.users(kabiro.actorID));

export const createAccount = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(managedUserInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.access.createUser(kabiro.actorID, input),
  );

export const setAccountAccess = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), z.boolean()))
  .handler(({ data: [userID, disabled], context: { kabiro } }) =>
    kabiro.access.setAccountAccess(kabiro.actorID, userID, disabled),
  );

export const endAccountSessions = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(idArg)
  .handler(({ data: [userID], context: { kabiro } }) =>
    kabiro.access.endAccountSessions(kabiro.actorID, userID),
  );

export const getProjectMembers = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.access.members(kabiro.actorID, projectID),
  );

export const saveProjectMember = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), memberInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.access.setMember(kabiro.actorID, projectID, input),
  );

export const removeProjectMember = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, userID], context: { kabiro } }) =>
    kabiro.access.removeMember(kabiro.actorID, projectID, userID),
  );

export const getIdentityConfiguration = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.access.identityConfiguration(kabiro.actorID));

export const saveIdentityConfiguration = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(identityConfigurationWrite))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.access.saveIdentity(kabiro.actorID, input),
  );

export const activateIdentityConfiguration = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(idArg)
  .handler(({ data: [commandID], context: { kabiro } }) =>
    kabiro.access.activateIdentity(kabiro.actorID, commandID),
  );

const addSSHKeyInput = z.object({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});

export const listSSHKeys = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) => {
    if (!kabiro.sshKeys) return [];
    return kabiro.sshKeys.list(kabiro.actorID);
  });

export const addSSHKey = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(addSSHKeyInput))
  .handler(async ({ data: [input], context: { kabiro } }) => {
    if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
    return kabiro.sshKeys.add(kabiro.actorID, input);
  });

export const removeSSHKey = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(idArg)
  .handler(async ({ data: [keyID], context: { kabiro } }) => {
    if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
    return kabiro.sshKeys.remove(kabiro.actorID, keyID);
  });

export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async ({ context: { kabiro } }) => {
    if (!kabiro.sshGateway) return { enabled: false, host: "", port: 2222 };
    return kabiro.sshGateway.publicConfig();
  });

registerSharedReads(
  getModelAvailability,
  getSetupDraft,
  getSetupInspection,
  getSetupReadiness,
  getUsage,
  getSpendingStatus,
  getContractPrices,
  getSecurityPolicy,
  getAuthenticationState,
  getAccounts,
  getProjectMembers,
  getIdentityConfiguration,
  listSSHKeys,
  getSSHGatewayInfo,
);
