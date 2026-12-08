import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { projectEnvironment } from "#db/schema";
import { runtimeConnectorTokens, runtimeProjectEntryToken } from "#domain/runtime/identity";
import type { SystemContract } from "#domain/system-contract/system-contract";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import {
  parseSubstrateProjectTemplate,
  type SubstrateProjectTemplate,
} from "#runtime-kubernetes/substrate-project-template";
import { prepareRuntimeRepository, runtimeSourceCapability } from "./git-http";
import {
  type BoundNativeProvisioningFacts,
  boundNativeProvisioningChecks,
  boundNativeProvisioningKinds,
  boundNativeProvisioningResource,
  dispatchProvisionResourceIn,
  provisionBoundNativeResources,
  rejectProvisionResourceIn,
  rememberProvisionResourceIn,
} from "./substrate-bound-provisioning";
import type { SubstrateWorkspaceConfiguration } from "./substrate-configuration";
import { renderSubstrateTemplate, substrateBootstrapCA } from "./substrate-template";

export type SubstrateDatabase = ReturnType<typeof createDatabase>;
export type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;
export type ProjectStartupConfiguration = {
  systemContract: SystemContract | null;
  actorTemplate: { path: string; content: string; sha256: string } | null;
};
export type FrozenProjectTemplate = NonNullable<ProjectStartupConfiguration["actorTemplate"]>;
export type ProjectConfigurationReader = (
  repository: string,
  revision: string,
  actorTemplatePath: string,
) => Promise<ProjectStartupConfiguration>;

export const substrateAtespaceName = (attemptID: string, sharedAtespace?: string) =>
  sharedAtespace ?? `fa-${attemptID.replaceAll("-", "")}`;

export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;

export function buildAppChannels(contract: SystemContract) {
  return contract.apps.map((app) => ({
    name: declaredAppName(app.id, contract.primaryApp),
    kind: "app" as const,
    target: `http://127.0.0.1:${app.port}`,
    healthPath: app.healthPath,
  }));
}

export async function nativeProjectConfiguration(
  retained: FrozenProjectTemplate | undefined,
  read: ProjectConfigurationReader | undefined,
  repository: string,
  revision: string,
  path: string,
) {
  if (!retained && !read)
    throw new Error("Native execution requires the normal exact-revision Project reader");
  const frozen = retained ?? (await read?.(repository, revision, path))?.actorTemplate;
  if (!frozen) throw new Error(`Saved ${path} is required for native execution`);
  if (
    frozen.path !== path ||
    createHash("sha256").update(frozen.content).digest("hex") !== frozen.sha256
  )
    throw new Error("Project ActorTemplate version is unconfirmed");
  return { frozen, template: parseSubstrateProjectTemplate(frozen.content) };
}

export async function assertCurrentSubstrateDatabase(
  sql: SubstrateDatabase["client"],
  expectedDatabase: string,
  errorMessage: string,
) {
  const [currentDatabase] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
  if (currentDatabase?.name !== expectedDatabase) throw new Error(errorMessage);
}

export async function readProjectEnvironmentIn(
  sql: SubstrateSQL,
  projectID: string,
  environmentName: "development" | "main-preview",
) {
  const [row] = await drizzleTransaction(sql)
    .select({
      version: projectEnvironment.version,
      secretKey: projectEnvironment.secretKey,
    })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, projectID),
        eq(projectEnvironment.environment, environmentName),
      ),
    );
  return row ? { version: Number(row.version), secretKey: row.secretKey ?? null } : undefined;
}

export function buildBoundSubstrateBase(
  config: SubstrateWorkspaceConfiguration,
  row: BoundNativeProvisioningFacts & { generation: number; templateSHA256: string },
  unconfirmedMessage: string,
) {
  if (!row.atespace || !row.template || !row.policy) throw new Error(unconfirmedMessage);
  return {
    deployment: config.deployment,
    database: config.database,
    projectID: config.projectID,
    generation: row.generation,
    connection: config.connection,
    connectorURL: config.connectorURL,
    profile: config.profile,
    runtime: config.runtime,
    workerSelector: config.workerSelector,
    egressHosts: config.egressHosts,
    ...(config.resources ? { resources: config.resources } : {}),
    ...(config.atespace
      ? { atespace: config.atespace, templateName: row.template.metadata.name }
      : {}),
    atespaceUID: row.atespace.metadata.uid,
    templateUID: row.template.metadata.uid,
    templateVersion: row.template.metadata.version,
    templateSHA256: row.templateSHA256,
  };
}

export type SubstrateAssignmentChannel = {
  name: string;
  kind: string;
  target: string;
  healthPath?: string | undefined;
};
export type SubstrateAssignmentProcess = {
  name: string;
  label?: string | undefined;
  command: readonly string[];
  env?: Record<string, string | undefined> | undefined;
};

export function renderBoundSubstrateTemplate(options: {
  config: SubstrateWorkspaceConfiguration;
  secret: string;
  attemptID: string;
  generation: number;
  revision: string;
  actorTemplatePath: string;
  projectTemplate: { path: string; sha256: string };
  nativeProject: SubstrateProjectTemplate;
  environmentVersion: number;
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch?: string;
  browserToolsImage?: string;
  initialWriterEpoch?: number;
  initialReadOnly?: boolean;
}) {
  const atespace = substrateAtespaceName(options.attemptID, options.config.atespace);
  const templateName = options.config.atespace
    ? `runtime-${options.attemptID.replaceAll("-", "")}`
    : "runtime";
  const kabiroOrigin = `https://${new URL(options.config.connectorURL).host}`;
  const repositoryURL = new URL(
    `/internal/runtime-source/${options.attemptID}/${runtimeSourceCapability(options.attemptID)}`,
    kabiroOrigin,
  ).href;
  const tokens = runtimeConnectorTokens(options.secret, options.attemptID, options.generation);
  const bootstrap = {
    entryTokens: Object.fromEntries(
      options.nativeProject.containers.map(({ name }) => [
        name,
        runtimeProjectEntryToken(options.secret, options.attemptID, options.generation, name),
      ]),
    ),
    projectTemplate: {
      path: options.projectTemplate.path,
      sha256: options.projectTemplate.sha256,
    },
    assignment: {
      version: 1,
      runtimeAttemptId: options.attemptID,
      generation: options.generation,
      workspaceFolder: "/var/lib/kabiro/source/project",
      remoteWorkspaceFolder: "/workspace/project",
      repositoryUrl: repositoryURL,
      repositoryIdentity: options.config.projectID,
      preserveWorkspace: true,
      revision: options.revision,
      actorTemplatePath: options.actorTemplatePath,
      controlUrl: options.config.connectorURL,
      connectorStateDir: "/var/lib/kabiro/control",
      channels: options.channels,
      processes: options.processes,
      environmentVersion: options.environmentVersion,
      ...(options.browserToolsImage ? { browserToolsImage: options.browserToolsImage } : {}),
    },
    source: {
      workspaceId: options.sourceWorkspaceID,
      projectId: options.config.projectID,
      revision: options.revision,
      ...(options.branch !== undefined ? { branch: options.branch } : {}),
      repositoryUrl: repositoryURL,
      originUrl: repositoryURL,
    },
    parentToken: tokens.parent,
    childToken: tokens.child,
    kabiroCA: substrateBootstrapCA(options.config.kabiroCAFile),
    ...(options.initialWriterEpoch !== undefined
      ? { initialWriterEpoch: options.initialWriterEpoch }
      : {}),
    ...(options.initialReadOnly !== undefined ? { initialReadOnly: options.initialReadOnly } : {}),
  };
  return renderSubstrateTemplate(
    atespace,
    options.config,
    bootstrap,
    options.nativeProject,
    templateName,
  );
}

export async function verifyRetainedWorkspaceResources(
  editor: SubstrateCall,
  atespace: string,
  editorPrincipal: string,
  templateSHA256: string,
  original: BoundNativeProvisioningFacts,
  options?: { sharedAtespace?: boolean; templateName?: string },
) {
  const checks = boundNativeProvisioningChecks(
    "Workspace",
    atespace,
    editorPrincipal,
    { metadata: { name: options?.templateName ?? original.template?.metadata.name ?? "runtime" } },
    templateSHA256,
    Boolean(options?.sharedAtespace),
  );
  await Promise.all(
    boundNativeProvisioningKinds.map(async (kind) => {
      const check = checks(kind);
      const actual = boundNativeProvisioningResource.parse(
        await editor(check.getMethod, check.getRequest),
      );
      check.requireOriginal(actual, original[kind], original[`${kind}AttemptedAt`]);
    }),
  );
}

export async function provisionAndPrepareBoundResources<T extends BoundNativeProvisioningFacts>(
  sql: SubstrateDatabase["client"],
  options: {
    label: "Workspace" | "Verification" | "isolated";
    atespace: string;
    sharedAtespace?: boolean;
    editorPrincipal: string;
    template: ReturnType<typeof renderSubstrateTemplate>;
    templateSHA256: string;
    identity: Parameters<typeof dispatchProvisionResourceIn>[1];
    editor: SubstrateCall;
    owner: SubstrateCall;
    authorize(): Promise<unknown>;
    read(): Promise<T>;
    attemptID?: string;
    repository?: string;
    revision?: string;
  },
): Promise<T> {
  const row = await provisionBoundNativeResources({
    label: options.label,
    checks: boundNativeProvisioningChecks(
      options.label,
      options.atespace,
      options.editorPrincipal,
      options.template,
      options.templateSHA256,
      options.sharedAtespace,
    ),
    editor: options.editor,
    owner: options.owner,
    ...(options.sharedAtespace ? { sharedAtespace: true } : {}),
    authorize: options.authorize,
    read: options.read,
    dispatch: (kind) => dispatchProvisionResourceIn(sql, options.identity, kind),
    reject: (kind) => rejectProvisionResourceIn(sql, options.identity, kind),
    remember: (kind, value) => rememberProvisionResourceIn(sql, options.identity, kind, value),
  });
  if (options.repository?.startsWith("file://") && options.attemptID && options.revision)
    await prepareRuntimeRepository(options.attemptID, options.repository, options.revision);
  return row;
}
