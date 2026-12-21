import { z } from "zod";
import { projectSetupCreate, setupTask } from "#domain/project";
import { executionPolicyCommand, usageMonth } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/contracts";
import {
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  type KabiroRpcContext,
  procedure as p,
  publicProcedure,
  twoIdsInput as twoIds,
  schemaInput as v,
} from "./server";

const bootstrapIn = v(z.strictObject({ pathname: z.string().max(2048).optional() }).optional());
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
  keys: KabiroRpcContext["sshKeys"],
): asserts keys is NonNullable<KabiroRpcContext["sshKeys"]> {
  if (!keys) throw new CommandError("unavailable", "SSH keys are unavailable");
}

export const platformProcedures = {
  // Bootstrap
  getBootstrap: publicProcedure(bootstrapIn, (k, d) =>
    k.readBootstrap(d?.pathname !== undefined ? { pathname: d.pathname } : undefined),
  ),
  getModelAvailability: p(empty, async (k) => ({
    modelRelayConfigured: await k.bootstrap.modelAvailability(),
  })),

  // Setup
  createSetupProject: p(v(projectSetupCreate), (k, a, d) => k.setup.controller.create(a, d)),
  getSetupInspection: p(id, (k, a, d) => k.setup.inspection.view(d, a)),
  startSetupInspection: p(id, (k, a, d) => k.setup.inspection.start(d, a)),
  getSetupReadiness: p(id, (k, a, d) => k.setup.readiness.status(d, a)),
  retrySetupTask: p(idWith(setupTask), (k, a, d) => k.setup.readiness.retryTask(a, d.id, d.input)),

  // Usage
  getUsage: p(getUsageIn, (k, a, d) => k.usage.get(a, d.projectId, d.month ?? undefined)),
  saveUsage: p(saveUsageIn, (k, a, d) => k.usage.set(a, d.projectId, d.input)),

  // Access & Identity
  listAccessTokens: p(empty, (k, a) => k.access.listAccessTokens(a)),
  createAccessToken: p(createTokenIn, (k, a, d) => k.access.createAccessToken(a, d)),
  revokeAccessToken: p(id, (k, a, d) => k.access.revokeAccessToken(a, d)),
  getSecurityPolicy: p(empty, (k) => k.access.policy()),
  getPasswordChangeState: p(empty, (k, a) => k.access.passwordChange(a)),
  changeOwnPassword: p(v(passwordChangeInput), (k, a, d) =>
    k.access.changePassword(a, k.sessionID, d),
  ),
  updateOwnProfile: p(v(ownProfileInput), (k, a, d) => k.access.updateOwnProfile(a, d)),
  endOwnSessions: p(empty, (k, a) => k.access.endOwnSessions(a)),
  getAccounts: p(empty, (k, a) => k.access.users(a)),
  createAccount: p(v(managedUserInput), (k, a, d) => k.access.createUser(a, d)),
  setAccountAccess: p(idWith(z.boolean()), (k, a, d) =>
    k.access.setAccountAccess(a, d.id, d.input),
  ),
  endAccountSessions: p(id, (k, a, d) => k.access.endAccountSessions(a, d)),
  getProjectMembers: p(id, (k, a, d) => k.access.members(a, d)),
  saveProjectMember: p(idWith(memberInput), (k, a, d) => k.access.setMember(a, d.id, d.input)),
  removeProjectMember: p(twoIds, (k, a, d) => k.access.removeMember(a, d.projectId, d.id)),
  listSSHKeys: p(empty, async (k, a) => (k.sshKeys ? k.sshKeys.list(a) : [])),
  addSSHKey: p(v(addSSHKeyIn), (k, a, d) => {
    assertSSHKeys(k.sshKeys);
    return k.sshKeys.add(a, d);
  }),
  removeSSHKey: p(id, (k, a, d) => {
    assertSSHKeys(k.sshKeys);
    return k.sshKeys.remove(a, d);
  }),
  getSSHGatewayInfo: p(empty, async (k) =>
    k.sshGateway ? k.sshGateway.publicConfig() : { enabled: false, host: "", port: 2222 },
  ),
} as const;
