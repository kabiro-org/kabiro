import { createServerFn } from "@tanstack/solid-start";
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
  idAndInput as idWith,
  idInput as id,
  type KabiroFunctionContext,
  noInput as empty,
  schemaInput as v,
  twoIdsInput as twoIds,
  withActor as run,
  writeMiddleware,
} from "./context";

const bootstrapIn = v(z.strictObject({ pathname: z.string().max(2048).optional() }).optional());
const setupCommitIn = z.strictObject({
  mode: z.enum(["main", "pr"]),
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(200), content: z.string().max(64_000) }))
    .max(6)
    .optional(),
});
const getUsageIn = v(
  z.strictObject({ projectId: z.uuid().nullable(), month: usageMonth.nullable().optional() }),
);
const saveUsageIn = v(
  z.strictObject({ projectId: z.uuid().nullable(), input: executionPolicyCommand }),
);
const createTokenIn = v(
  z.strictObject({
    name: z.string().trim().min(1).max(120),
    scopes: z.array(z.enum(["kabiro:read", "kabiro:work"])).optional(),
    expiresInDays: z.number().int().min(1).max(365).optional(),
  }),
);
const addSSHKeyIn = z.strictObject({
  title: z.string().trim().max(80).optional(),
  publicKey: z.string().trim().min(16).max(16384),
});
function assertSSHKeys(
  keys: KabiroFunctionContext["sshKeys"],
): asserts keys is NonNullable<KabiroFunctionContext["sshKeys"]> {
  if (!keys) throw new CommandError("unavailable", "SSH keys are unavailable");
}

// Bootstrap
export const getBootstrap = createServerFn({ method: "POST" })
  .validator(bootstrapIn)
  .handler(({ data, context: { kabiro } }) =>
    kabiro.readBootstrap(data?.pathname !== undefined ? { pathname: data.pathname } : undefined),
  );
export const getModelAvailability = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(async ({ context: { kabiro } }) => ({
    modelRelayConfigured: await kabiro.bootstrap.modelAvailability(),
  }));

// Setup
export const createSetupProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(projectSetupCreate))
  .handler(run((kabiro, a, d) => kabiro.setup.controller.create(a, d)));
export const getSetupInspection = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.setup.inspection.view(d, a)));
export const startSetupInspection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.setup.inspection.start(d, a)));
export const proposeProjectSetup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.setup.inspection.propose(d, a)));
export const commitProjectSetup = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(setupCommitIn))
  .handler(run((kabiro, a, d) => kabiro.setup.inspection.commitProposal(d.id, a, d.input)));
export const getSetupReadiness = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.setup.readiness.status(d, a)));
export const retrySetupTask = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(setupTask))
  .handler(run((kabiro, a, d) => kabiro.setup.readiness.retryTask(a, d.id, d.input)));

// Usage
export const getUsage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(getUsageIn)
  .handler(run((kabiro, a, d) => kabiro.usage.get(a, d.projectId, d.month ?? undefined)));
export const saveUsage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(saveUsageIn)
  .handler(
    run(async (kabiro, a, d): Promise<UsageSettingsView> => {
      const updated = await kabiro.usage.set(a, d.projectId, d.input);
      return updated && typeof updated === "object" && "scopes" in updated
        ? (updated as UsageSettingsView)
        : kabiro.usage.get(a, d.projectId);
    }),
  );

// Access & Identity
export const listAccessTokens = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.access.listAccessTokens(a)));
export const createAccessToken = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(createTokenIn)
  .handler(run((kabiro, a, d) => kabiro.access.createAccessToken(a, d)));
export const revokeAccessToken = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.access.revokeAccessToken(a, d)));
export const getSecurityPolicy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(({ context: { kabiro } }) => kabiro.access.policy());
export const getPasswordChangeState = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.access.passwordChange(a)));
export const changeOwnPassword = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(passwordChangeInput))
  .handler(run((kabiro, a, d) => kabiro.access.changePassword(a, kabiro.sessionID, d)));
export const updateOwnProfile = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(ownProfileInput))
  .handler(run((kabiro, a, d) => kabiro.access.updateOwnProfile(a, d)));
export const endOwnSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.access.endOwnSessions(a)));
export const getAccounts = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.access.users(a)));
export const createAccount = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(managedUserInput))
  .handler(run((kabiro, a, d) => kabiro.access.createUser(a, d)));
export const setAccountAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(z.boolean()))
  .handler(run((kabiro, a, d) => kabiro.access.setAccountAccess(a, d.id, d.input)));
export const endAccountSessions = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.access.endAccountSessions(a, d)));
export const getProjectMembers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.access.members(a, d)));
export const saveProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(memberInput))
  .handler(run((kabiro, a, d) => kabiro.access.setMember(a, d.id, d.input)));
export const removeProjectMember = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIds)
  .handler(run((kabiro, a, d) => kabiro.access.removeMember(a, d.projectId, d.id)));
export const listSSHKeys = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run(async (kabiro, a) => (kabiro.sshKeys ? kabiro.sshKeys.list(a) : [])));
export const addSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(addSSHKeyIn))
  .handler(
    run((kabiro, a, d) => {
      assertSSHKeys(kabiro.sshKeys);
      return kabiro.sshKeys.add(a, d);
    }),
  );
export const removeSSHKey = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(
    run((kabiro, a, d) => {
      assertSSHKeys(kabiro.sshKeys);
      return kabiro.sshKeys.remove(a, d);
    }),
  );
export const getSSHGatewayInfo = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(async ({ context: { kabiro } }) =>
    kabiro.sshGateway ? kabiro.sshGateway.publicConfig() : { enabled: false, host: "", port: 2222 },
  );
