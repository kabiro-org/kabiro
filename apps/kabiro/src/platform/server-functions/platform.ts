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
  idAndInput,
  idInput,
  noInput,
  schemaInput,
  twoIdsInput,
  withActor,
  writeMiddleware,
} from "./context";

// --- Bootstrap ---

const bootstrapInput = schemaInput(
  z.strictObject({ pathname: z.string().max(2048).optional() }).optional(),
);

export const getBootstrap = createServerFn({ method: "POST" })
  .validator(bootstrapInput)
  .handler(({ data, context: { kabiro } }) =>
    kabiro.readBootstrap(data?.pathname !== undefined ? { pathname: data.pathname } : undefined),
  );

export const getModelAvailability = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(async ({ context: { kabiro } }) => ({
    modelRelayConfigured: await kabiro.bootstrap.modelAvailability(),
  }));

// --- Setup ---

export const createSetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(projectSetupCreate))
  .handler(withActor((kabiro, actor, input) => kabiro.setup.controller.create(actor, input)));

export const getSetupInspection = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.setup.inspection.view(id, actor)));

export const startSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.setup.inspection.start(id, actor)));

export const proposeProjectSetup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.setup.inspection.propose(id, actor)));

const setupCommitInput = z.strictObject({
  mode: z.enum(["main", "pr"]),
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(200), content: z.string().max(64_000) }))
    .max(6)
    .optional(),
});

export const commitProjectSetup = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(setupCommitInput))
  .handler(
    withActor((kabiro, actor, { id: projectID, input }) =>
      kabiro.setup.inspection.commitProposal(projectID, actor, input),
    ),
  );

export const getSetupReadiness = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.setup.readiness.status(id, actor)));

export const retrySetupTask = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(setupTask))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.setup.readiness.retryTask(actor, id, input)),
  );

// --- Usage ---

const getUsageInput = schemaInput(
  z.strictObject({
    projectId: z.uuid().nullable(),
    month: usageMonth.nullable().optional(),
  }),
);

export const getUsage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(getUsageInput)
  .handler(
    withActor((kabiro, actor, { projectId, month }) =>
      kabiro.usage.get(actor, projectId, month ?? undefined),
    ),
  );

const saveUsageInput = schemaInput(
  z.strictObject({
    projectId: z.uuid().nullable(),
    input: executionPolicyCommand,
  }),
);

export const saveUsage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(saveUsageInput)
  .handler(
    withActor(async (kabiro, actor, { projectId, input }): Promise<UsageSettingsView> => {
      const updated = await kabiro.usage.set(actor, projectId, input);
      if (updated && typeof updated === "object" && "scopes" in updated) {
        return updated as UsageSettingsView;
      }
      return kabiro.usage.get(actor, projectId);
    }),
  );

// --- Access & Identity ---

const mcpAuthorizationInput = schemaInput(z.strictObject({ query: z.string().max(16384) }));

export const getMCPAuthorization = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(mcpAuthorizationInput)
  .handler(({ data: { query }, context: { kabiro } }) => {
    const request = getRequest();
    if (!request) throw new Error("MCP authorization requires its authenticated request");
    return kabiro.access.mcpAuthorization(request, query);
  });

export const getSecurityPolicy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(({ context: { kabiro } }) => kabiro.access.policy());

export const getPasswordChangeState = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.access.passwordChange(actor)));

export const changeOwnPassword = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(passwordChangeInput))
  .handler(
    withActor((kabiro, actor, input) =>
      kabiro.access.changePassword(actor, kabiro.sessionID, input),
    ),
  );

export const updateOwnProfile = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(ownProfileInput))
  .handler(withActor((kabiro, actor, input) => kabiro.access.updateOwnProfile(actor, input)));

export const getSignOutDestination = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(({ context: { kabiro } }) => kabiro.access.signOutDestination());

export const endOwnSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.access.endOwnSessions(actor)));

export const getAccounts = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.access.users(actor)));

export const createAccount = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(managedUserInput))
  .handler(withActor((kabiro, actor, input) => kabiro.access.createUser(actor, input)));

export const setAccountAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(z.boolean()))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.access.setAccountAccess(actor, id, input)),
  );

export const endAccountSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.access.endAccountSessions(actor, id)));

export const getProjectMembers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.access.members(actor, id)));

export const saveProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(memberInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.access.setMember(actor, id, input)));

export const removeProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsInput)
  .handler(
    withActor((kabiro, actor, { projectId, id }) =>
      kabiro.access.removeMember(actor, projectId, id),
    ),
  );

const addSSHKeyInput = z.object({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});

export const listSSHKeys = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor(async (kabiro, actor) => (kabiro.sshKeys ? kabiro.sshKeys.list(actor) : [])));

export const addSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(addSSHKeyInput))
  .handler(
    withActor(async (kabiro, actor, input) => {
      if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return kabiro.sshKeys.add(actor, input);
    }),
  );

export const removeSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(
    withActor(async (kabiro, actor, id) => {
      if (!kabiro.sshKeys) throw new CommandError("unavailable", "SSH keys are unavailable");
      return kabiro.sshKeys.remove(actor, id);
    }),
  );

export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(async ({ context: { kabiro } }) =>
    kabiro.sshGateway ? kabiro.sshGateway.publicConfig() : { enabled: false, host: "", port: 2222 },
  );
