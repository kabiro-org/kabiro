import { and, desc, eq, isNotNull, ne, sql as query, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { runtimeAttempt, type SubstrateProvisionResources } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import {
  nativeMetadata,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown } from "../../agents/agent/api";
import { prepareRuntimeRepository } from "./git-http";
import type { RuntimeHub } from "./hub";
import { createSubstrateExecution, substrateTemplateSHA256 } from "./substrate";
import { withRuntimeSingleflight } from "./substrate-authority";
import {
  absentBoundNativeResource,
  createSubstrateControls,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  projectAtespaceName,
  readProjectEnvironmentIn,
  recoverProvisions,
  renderBoundSubstrateTemplate,
  resolveProjectBaseTag,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import type { SubstrateExecutionConfig } from "./substrate-exec-actor";
import type { renderSubstrateTemplate } from "./substrate-template";

type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;

const boundNativeProvisioningResource = z.object({ metadata: nativeMetadata }).loose();
type Resource = z.infer<typeof boundNativeProvisioningResource>;
const boundNativeProvisioningKinds = ["atespace", "policy", "template"] as const;
type Kind = (typeof boundNativeProvisioningKinds)[number];

export type BoundNativeProvisioningFacts = {
  atespace: Resource | null;
  policy: Resource | null;
  template: Resource | null;
};

export type SavedProvisionRow<Intent extends { configuration: SubstrateWorkspaceConfiguration }> =
  BoundNativeProvisioningFacts & {
    ownerId: string;
    kind: string;
    projectId: string;
    generation: number;
    runtimeAttemptId: string;
    intent: Intent;
    resources: SubstrateProvisionResources | null;
    retained: SubstrateWorkspaceConfiguration;
  };

const PROVISION_SELECT = <Intent>() => ({
  id: runtimeAttempt.id,
  workspaceId: runtimeAttempt.workspaceId,
  verificationId: runtimeAttempt.verificationId,
  isolatedOwnerId: runtimeAttempt.isolatedOwnerId,
  isolatedKind: runtimeAttempt.isolatedKind,
  projectId: runtimeAttempt.projectId,
  generation: runtimeAttempt.generation,
  intent: query<Intent | null>`${runtimeAttempt.provisionIntent}`,
  resources: runtimeAttempt.provisionResources,
});

type SavedProvisionVerify = (row: {
  ownerId: string;
  kind: string;
  projectId: string;
  generation: number;
  runtimeAttemptId: string;
}) => boolean;

async function hydrateSavedProvision<
  Intent extends { configuration: SubstrateWorkspaceConfiguration },
>(
  sql: SubstrateSQL,
  config: SubstrateWorkspaceConfiguration,
  raw:
    | {
        id: string;
        workspaceId: string | null;
        verificationId: string | null;
        isolatedOwnerId: string | null;
        isolatedKind: string | null;
        projectId: string;
        generation: number;
        intent: Intent | null;
        resources: SubstrateProvisionResources | null;
      }
    | undefined,
  errorMessage: string,
  verify?: SavedProvisionVerify,
): Promise<SavedProvisionRow<Intent>> {
  const ownerId = raw?.workspaceId ?? raw?.verificationId ?? raw?.isolatedOwnerId ?? null;
  if (!raw || !ownerId || !raw.intent) throw new Error(errorMessage);
  const row = {
    ownerId,
    kind: raw.isolatedKind ?? "workspace",
    projectId: raw.projectId,
    generation: raw.generation,
    runtimeAttemptId: raw.id,
    intent: raw.intent,
    resources: raw.resources,
  };
  if (verify && !verify(row)) throw new Error(errorMessage);
  const retained = retainedSubstrateConfiguration(
    await resolveProjectSubstrateConfig(sql, config),
    row.intent.configuration,
  );
  const val = (k: Kind) =>
    row.resources?.[k]?.value ? (row.resources[k].value as Resource) : null;
  return {
    ...row,
    retained,
    atespace: val("atespace"),
    policy: val("policy"),
    template: val("template"),
  };
}

function buildBoundSubstrateBase(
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
    ...(config.openRegistryEgress !== undefined
      ? { openRegistryEgress: config.openRegistryEgress }
      : {}),
    ...(config.resources ? { resources: config.resources } : {}),
    atespace: row.atespace.metadata.name,
    templateName: row.template.metadata.name,
    atespaceUID: row.atespace.metadata.uid,
    templateUID: row.template.metadata.uid,
    templateVersion: row.template.metadata.version,
    templateSHA256: row.templateSHA256,
  };
}

/** Shared owner scaffold for Workspace, Verification, and Isolated Substrate controllers. */
export function createSubstrateOwner<
  Intent extends { configuration: SubstrateWorkspaceConfiguration; templateSHA256: string },
  Bound extends SubstrateExecutionConfig,
>(opts: {
  database: SubstrateDatabase;
  hub: RuntimeHub;
  secret: string;
  input: SubstrateWorkspaceConfiguration;
  editorCall?: SubstrateCall | undefined;
  provisionerCall?: SubstrateCall | undefined;
  shutdownCoding: CodingRuntimeShutdown;
  savedErrorMessage: string;
  unconfirmedMessage: string;
  verifySaved?: SavedProvisionVerify;
  attemptWhere: SQL | undefined;
  recoverWhere: SQL | undefined;
  recoverOrderBy?: (SQL | AnyPgColumn)[];
  recoverLabel: string;
  ignoreRecoverCommandError?: boolean;
  bindExtra: (
    row: SavedProvisionRow<Intent>,
  ) => Omit<Bound, keyof ReturnType<typeof buildBoundSubstrateBase>>;
  recoverRow?: (
    row: { id: string; state: string },
    runtime: ReturnType<typeof createSubstrateExecution> | undefined,
  ) => Promise<void>;
}) {
  const { config, editor, owner } = createSubstrateControls(
    opts.input,
    opts.editorCall,
    opts.provisionerCall,
  );
  const { database, hub, secret, shutdownCoding } = opts;

  const loadByWhere = async (where: SQL | undefined, sql: SubstrateSQL = database.client) => {
    const [raw] = await drizzleTransaction(sql)
      .select(PROVISION_SELECT<Intent>())
      .from(runtimeAttempt)
      .where(and(where, isNotNull(runtimeAttempt.provisionIntent)));
    return hydrateSavedProvision<Intent>(
      sql,
      config,
      raw,
      opts.savedErrorMessage,
      opts.verifySaved,
    );
  };

  const boundConfiguration = (row: SavedProvisionRow<Intent>): Bound =>
    ({
      ...buildBoundSubstrateBase(
        row.retained,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        opts.unconfirmedMessage,
      ),
      ...opts.bindExtra(row),
    }) as Bound;

  const execution = (row: SavedProvisionRow<Intent>) =>
    createSubstrateExecution(
      database,
      hub,
      secret,
      boundConfiguration(row),
      shutdownCoding,
      editor,
    );

  const forAttempt = async (attemptID: string, sql: SubstrateSQL = database.client) => {
    const [raw] = await drizzleTransaction(sql)
      .select(PROVISION_SELECT<Intent>())
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.projectId, config.projectID),
          ne(runtimeAttempt.state, "provisioning"),
          isNotNull(runtimeAttempt.provisionIntent),
          opts.attemptWhere,
        ),
      );
    if (!raw) return undefined;
    return execution(
      await hydrateSavedProvision<Intent>(
        sql,
        config,
        raw,
        opts.savedErrorMessage,
        opts.verifySaved,
      ),
    );
  };

  const recover = async () => {
    const baseQuery = database.db
      .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.projectId, config.projectID),
          isNotNull(runtimeAttempt.provisionIntent),
          opts.recoverWhere,
        ),
      );
    const rows = opts.recoverOrderBy
      ? await baseQuery.orderBy(...opts.recoverOrderBy)
      : await baseQuery;
    await recoverProvisions(
      rows,
      opts.recoverLabel,
      async (row) => {
        const runtime = await forAttempt(row.id);
        if (opts.recoverRow) await opts.recoverRow(row, runtime);
        else await runtime?.recover();
      },
      opts.ignoreRecoverCommandError,
    );
  };

  return { config, editor, owner, loadByWhere, boundConfiguration, execution, forAttempt, recover };
}

/** Shared template rendering + project environment resolution for isolated & verification plans. */
export async function renderOwnedProjectTemplate(opts: {
  sql: SubstrateDatabase["client"];
  secret: string;
  config: SubstrateWorkspaceConfiguration;
  envName: "development" | "main-preview" | null;
  priorTemplate?: FrozenProjectTemplate | undefined;
  readConfiguration?: ProjectConfigurationReader | undefined;
  repository: string;
  revision: string;
  actorTemplatePath: string;
}) {
  const [envRow, nativeProject] = await Promise.all([
    opts.envName
      ? readProjectEnvironmentIn(opts.sql, opts.config.projectID, opts.envName)
      : Promise.resolve(undefined),
    nativeProjectConfiguration(
      opts.priorTemplate,
      opts.readConfiguration,
      opts.repository,
      opts.revision,
      opts.actorTemplatePath,
    ),
  ]);
  const template = renderBoundSubstrateTemplate({
    config: opts.config,
    secret: opts.secret,
    nativeProject: nativeProject.template,
  });
  return {
    envRow,
    projectTemplate: nativeProject.frozen,
    template,
    templateSHA256: substrateTemplateSHA256(template),
  };
}

export async function provisionBoundNativeResources<T extends BoundNativeProvisioningFacts>(input: {
  atespace: string;
  editorPrincipal: string;
  template: { metadata: { name: string } } & Record<string, unknown>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  projectID?: string;
  read(): Promise<T>;
  authorize(): Promise<unknown>;
  remember(kind: Kind, value: Resource): Promise<unknown>;
}): Promise<T> {
  const specs = {
    atespace: {
      name: input.atespace,
      getMethod: "GetAtespace",
      createMethod: "CreateAtespace",
      getRequest: { atespace: { name: input.atespace } },
      createRequest: { atespace: { metadata: { name: input.atespace } } },
    },
    policy: {
      name: "default",
      getMethod: "GetAtespaceAccessPolicy",
      createMethod: "CreateAtespaceAccessPolicy",
      getRequest: { atespace: { name: input.atespace }, name: "default" },
      createRequest: {
        atespace: { name: input.atespace },
        accessPolicy: {
          metadata: { name: "default" },
          bindings: [{ role: "editor", members: [input.editorPrincipal] }],
        },
      },
    },
    template: {
      name: input.template.metadata.name,
      getMethod: "GetActorTemplate",
      createMethod: "CreateActorTemplate",
      getRequest: {
        actorTemplate: { atespace: input.atespace, name: input.template.metadata.name },
      },
      createRequest: { actorTemplate: input.template },
    },
  };
  let row = await input.read();
  let authorized = false;
  for (const kind of boundNativeProvisioningKinds) {
    const spec = specs[kind];
    const creator = kind === "template" ? input.editor : input.owner;
    const observer = kind === "template" || row.policy ? input.editor : input.owner;
    const lockKey =
      kind === "template"
        ? `project-template:${input.atespace}:${spec.name}`
        : `project-${kind}:${input.projectID ?? input.atespace}`;
    const actual = await withRuntimeSingleflight(lockKey, async (): Promise<Resource> => {
      const existing = await absentBoundNativeResource(observer, spec.getMethod, spec.getRequest);
      if (existing) return boundNativeProvisioningResource.parse(existing);
      if (!authorized) {
        await input.authorize();
        authorized = true;
      }
      try {
        return boundNativeProvisioningResource.parse(
          await creator(spec.createMethod, spec.createRequest),
        );
      } catch (error) {
        if (error instanceof SubstrateRPCError && error.code === "AlreadyExists")
          return boundNativeProvisioningResource.parse(
            await observer(spec.getMethod, spec.getRequest),
          );
        throw error;
      }
    });
    if (!row[kind]) {
      const remembered: Resource = kind === "template" ? { metadata: actual.metadata } : actual;
      await input.remember(kind, remembered);
      row = { ...row, [kind]: remembered };
    }
  }
  return row;
}

export async function provisionAndPrepareBoundResources<T extends BoundNativeProvisioningFacts>(
  sql: SubstrateDatabase["client"],
  options: {
    atespace: string;
    projectID?: string;
    editorPrincipal: string;
    template: ReturnType<typeof renderSubstrateTemplate>;
    identity: SQL | undefined;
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
    ...options,
    remember: (k, v) =>
      drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({
          provisionResources: query`jsonb_set(${runtimeAttempt.provisionResources}, ARRAY[${k}::text], jsonb_build_object('value', ${JSON.stringify(v)}::text::jsonb), true)`,
        })
        .where(options.identity),
  });
  if (options.repository?.startsWith("file://") && options.attemptID && options.revision)
    await prepareRuntimeRepository(options.attemptID, options.repository, options.revision);
  return row;
}

export async function attachWorkspaceBaseTag<
  Intent extends {
    environment: { version: number };
    sourceTag?: { atespace: string; name: string } | undefined;
  },
  Row extends BoundNativeProvisioningFacts & { intent: Intent },
>(
  sql: SubstrateDatabase["client"],
  editor: SubstrateCall,
  workspaceID: string,
  phase: { attemptID: string; generation: number; atespace: string },
  provisioned: Row,
): Promise<Row> {
  if (provisioned.intent.sourceTag || !provisioned.template) return provisioned;
  const sourceTag = await resolveProjectBaseTag(
    editor,
    phase.atespace,
    provisioned.template.metadata.name,
    provisioned.intent.environment.version,
    provisioned.template.metadata.uid,
  );
  if (!sourceTag) return provisioned;
  const updated = await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({
      provisionIntent: query`${runtimeAttempt.provisionIntent} || jsonb_build_object('sourceTag', ${JSON.stringify(sourceTag)}::jsonb)`,
    })
    .where(
      and(
        eq(runtimeAttempt.id, phase.attemptID),
        eq(runtimeAttempt.workspaceId, workspaceID),
        eq(runtimeAttempt.generation, phase.generation),
        eq(runtimeAttempt.state, "provisioning"),
      ),
    )
    .returning({ id: runtimeAttempt.id });
  return updated.length === 1
    ? { ...provisioned, intent: { ...provisioned.intent, sourceTag } }
    : provisioned;
}

export async function provisionOwnedSubstrateAttempt<
  Intent extends { configuration: SubstrateWorkspaceConfiguration; templateSHA256: string },
  Scope,
  Row extends BoundNativeProvisioningFacts,
>(
  sql: SubstrateDatabase["client"],
  opts: {
    config: SubstrateWorkspaceConfiguration;
    ownerID: string;
    userID: string;
    kind: "verification" | "staging" | "publication";
    scopedProjectID?: string | undefined;
    editor: SubstrateCall;
    owner: SubstrateCall;
    isReplaceable(previous: {
      attemptID: string;
      generation: number;
      intent: Intent;
    }): Promise<boolean>;
    applyTier(fresh: boolean): boolean;
    resourceKind?: "workspace" | "preview" | undefined;
    authorizeIn(tx: DatabaseTransaction, attemptID: string): Promise<Scope>;
    buildPlan(input: {
      selected: SubstrateWorkspaceConfiguration;
      generation: number;
      attemptID: string;
      scope: Scope;
      priorIntent?: Intent | undefined;
    }): Promise<{
      template: ReturnType<typeof renderSubstrateTemplate>;
      intent: Intent;
      revision: string;
      declaredApps?: string[];
      repository?: string;
    }>;
    identity(attemptID: string): SQL | undefined;
    read(attemptID: string): Promise<Row>;
  },
): Promise<Row> {
  const ownerWhere =
    opts.kind === "verification"
      ? and(
          eq(runtimeAttempt.verificationId, opts.ownerID),
          eq(runtimeAttempt.isolatedKind, "verification"),
        )
      : and(
          eq(runtimeAttempt.isolatedOwnerId, opts.ownerID),
          eq(runtimeAttempt.isolatedKind, opts.kind),
          ...(opts.scopedProjectID ? [eq(runtimeAttempt.projectId, opts.scopedProjectID)] : []),
        );
  const [previous] = await drizzleTransaction(sql)
    .select({
      attemptID: runtimeAttempt.id,
      generation: runtimeAttempt.generation,
      intent: query<Intent>`${runtimeAttempt.provisionIntent}`,
    })
    .from(runtimeAttempt)
    .where(and(ownerWhere, isNotNull(runtimeAttempt.provisionIntent)))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  const replaced = previous ? await opts.isReplaceable(previous) : false;
  const fresh = !previous || replaced;
  const generation = fresh ? (replaced ? (previous?.generation ?? 0) + 1 : 1) : previous.generation;
  const attemptID = runtimeIdentity(opts.ownerID, generation).attemptID;
  const desired = await resolveProjectSubstrateConfig(sql, opts.config, {
    applyTier: opts.applyTier(fresh),
    ...(opts.resourceKind ? { kind: opts.resourceKind } : {}),
    oomStepFrom: replaced ? await previousCrashedOomResources(sql, opts.ownerID, opts.kind) : null,
  });
  const selected = fresh
    ? desired
    : retainedSubstrateConfiguration(desired, previous.intent.configuration);
  const authorize = () => sql.begin((tx) => opts.authorizeIn(tx, attemptID));
  const plan = await opts.buildPlan({
    selected,
    generation,
    attemptID,
    scope: await authorize(),
    priorIntent: fresh ? undefined : previous.intent,
  });
  if (fresh) {
    await sql.begin(async (tx) => {
      await opts.authorizeIn(tx, attemptID);
      await drizzleTransaction(tx)
        .insert(runtimeAttempt)
        .values({
          id: attemptID,
          projectId: opts.config.projectID,
          ...(opts.kind === "verification"
            ? { verificationId: opts.ownerID }
            : { isolatedOwnerId: opts.ownerID }),
          isolatedKind: opts.kind,
          generation,
          revision: plan.revision,
          state: "provisioning",
          declaredApps: plan.declaredApps ?? [],
          createdBy: opts.userID,
          provisionIntent: plan.intent,
          provisionResources: {},
        });
    });
  }
  return provisionAndPrepareBoundResources(sql, {
    atespace: projectAtespaceName(selected.projectID),
    projectID: selected.projectID,
    editorPrincipal: selected.editorPrincipal,
    template: plan.template,
    identity: opts.identity(attemptID),
    editor: opts.editor,
    owner: opts.owner,
    authorize,
    read: () => opts.read(attemptID),
    ...(plan.repository && plan.revision
      ? { attemptID, repository: plan.repository, revision: plan.revision }
      : {}),
  });
}
