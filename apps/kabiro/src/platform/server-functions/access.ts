import { getRequestEvent } from "@solidjs/web";
import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { identityConfigurationWrite } from "#domain/identity/configuration";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/commands";
import { CommandError } from "../../shared/command-error";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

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
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead(async (context) => context.access.policy()));

export const getAuthenticationState = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () =>
    kabiroRead(async (context) =>
      context.access.authentication(context.actorID, await context.isFresh()),
    ),
  );

export const getPasswordChangeState = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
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
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead(async (context) => context.access.signOutDestination()));

export const endOwnSessions = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () =>
    kabiroFreshWrite(async (context) => {
      await context.access.endOwnSessions(context.actorID);
    }),
  );

export const getAccounts = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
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
        z.uuid().parse(userID),
        z.boolean().parse(disabled),
      );
    }),
  );

export const endAccountSessions = createServerFn({ method: "POST" })
  .validator((args: [userID: string]) => args)
  .handler(async ({ data: [userID] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.endAccountSessions(context.actorID, z.uuid().parse(userID));
    }),
  );

export const getProjectMembers = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.access.members(context.actorID, z.uuid().parse(projectID))),
  );

export const saveProjectMember = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof memberInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.access.setMember(
        context.actorID,
        z.uuid().parse(projectID),
        memberInput.parse(input),
      ),
    ),
  );

export const removeProjectMember = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, userID: string]) => args)
  .handler(async ({ data: [projectID, userID] }) =>
    kabiroFreshWrite(async (context) => {
      await context.access.removeMember(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(userID),
      );
    }),
  );

export const getIdentityConfiguration = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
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
      context.access.activateIdentity(context.actorID, z.uuid().parse(commandID)),
    ),
  );

const addSSHKeyInput = z.object({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});

export const listSSHKeys = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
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
      return context.sshKeys.remove(context.actorID, z.uuid().parse(keyID));
    }),
  );

export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () =>
    kabiroRead(async (context) => {
      if (!context.sshGateway) return { enabled: false, host: "", port: 2222 };
      return context.sshGateway.publicConfig();
    }),
  );

registerSharedReads(
  getSecurityPolicy,
  getAccounts,
  getProjectMembers,
  getIdentityConfiguration,
  listSSHKeys,
  getSSHGatewayInfo,
);
