import { and, desc, eq, isNotNull, sql as query, type SQL } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { runtimeAttempt, type SubstrateProvisionResources } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import {
  nativeMetadata,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { prepareRuntimeRepository } from "./git-http";
import { withRuntimeSingleflight } from "./substrate-authority";
import {
  absentBoundNativeResource,
  assertCurrentSubstrateDatabase,
  boundNativeCreateRejected,
  getCachedVerifiedProfile,
  invalidateVerifiedSubstrateMetadata,
  previousCrashedOomResources,
  resolveProjectBaseTag,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
  setCachedVerifiedProfile,
  substrateAtespaceName,
  verifiedSubstrateTemplateSchema,
} from "./substrate-configuration";
import { type renderSubstrateTemplate, substrateTemplateSHA256 } from "./substrate-template";

type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;

export const boundNativeProvisioningResource = z.object({ metadata: nativeMetadata }).loose();
type Resource = z.infer<typeof boundNativeProvisioningResource>;
export const boundNativeProvisioningKinds = ["atespace", "policy", "template"] as const;
type Kind = (typeof boundNativeProvisioningKinds)[number];

export type BoundNativeProvisioningFacts = {
  atespace: Resource | null;
  policy: Resource | null;
  template: Resource | null;
  atespaceAttemptedAt: Date | null;
  policyAttemptedAt: Date | null;
  templateAttemptedAt: Date | null;
  atespaceRejected: boolean;
  policyRejected: boolean;
  templateRejected: boolean;
};

function readProvisionResources(
  resources: SubstrateProvisionResources | null | undefined,
): BoundNativeProvisioningFacts {
  const ts = (k: Kind) =>
    typeof resources?.[k]?.attemptedAt === "string" ? new Date(resources[k].attemptedAt) : null;
  const val = (k: Kind) => (resources?.[k]?.value ? (resources[k].value as Resource) : null);
  return {
    atespace: val("atespace"),
    policy: val("policy"),
    template: val("template"),
    atespaceAttemptedAt: ts("atespace"),
    policyAttemptedAt: ts("policy"),
    templateAttemptedAt: ts("template"),
    atespaceRejected: resources?.atespace?.rejected === true,
    policyRejected: resources?.policy?.rejected === true,
    templateRejected: resources?.template?.rejected === true,
  };
}

export async function loadSavedProvision<
  Intent extends { configuration: SubstrateWorkspaceConfiguration },
>(
  sql: SubstrateSQL,
  config: SubstrateWorkspaceConfiguration,
  where: SQL | undefined,
  errorMessage: string,
  verify?: (row: {
    ownerId: string;
    kind: string;
    projectId: string;
    generation: number;
    runtimeAttemptId: string;
  }) => boolean,
) {
  const [raw] = await drizzleTransaction(sql)
    .select({
      id: runtimeAttempt.id,
      workspaceId: runtimeAttempt.workspaceId,
      verificationId: runtimeAttempt.verificationId,
      isolatedOwnerId: runtimeAttempt.isolatedOwnerId,
      isolatedKind: runtimeAttempt.isolatedKind,
      projectId: runtimeAttempt.projectId,
      generation: runtimeAttempt.generation,
      intent: query<Intent | null>`${runtimeAttempt.provisionIntent}`,
      resources: runtimeAttempt.provisionResources,
    })
    .from(runtimeAttempt)
    .where(and(where, isNotNull(runtimeAttempt.provisionIntent)));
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
    { allowRevokedEgress: true },
  );
  return { ...row, retained, ...readProvisionResources(row.resources) };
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

const patchProvisionResourceIn = (
  sql: SubstrateSQL,
  where: SQL | undefined,
  kind: Kind,
  patch: SQL,
) =>
  drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({
      provisionResources: query`jsonb_set(${runtimeAttempt.provisionResources}, ARRAY[${kind}::text], COALESCE(${runtimeAttempt.provisionResources} -> ${kind}::text, '{}'::jsonb) || ${patch}, true)`,
    })
    .where(where);

export function boundNativeProvisioningChecks(
  label: "Workspace" | "Verification" | "isolated",
  atespace: string,
  editorPrincipal: string,
  template: { metadata: { name: string } } & Record<string, unknown>,
  templateSHA256: string,
  _sharedAtespace = false,
) {
  const decl = {
    atespace: {
      name: atespace,
      getMethod: "GetAtespace",
      createMethod: "CreateAtespace",
      getRequest: { atespace: { name: atespace } },
      createRequest: { atespace: { metadata: { name: atespace } } },
    },
    policy: {
      name: "default",
      getMethod: "GetAtespaceAccessPolicy",
      createMethod: "CreateAtespaceAccessPolicy",
      getRequest: { atespace: { name: atespace }, name: "default" },
      createRequest: {
        atespace: { name: atespace },
        accessPolicy: {
          metadata: { name: "default" },
          bindings: [{ role: "editor", members: [editorPrincipal] }],
        },
      },
    },
    template: {
      name: template.metadata.name,
      getMethod: "GetActorTemplate",
      createMethod: "CreateActorTemplate",
      getRequest: { actorTemplate: { atespace, name: template.metadata.name } },
      createRequest: { actorTemplate: template },
    },
  };
  return (kind: Kind) => ({
    ...decl[kind],
    atespace,
    templateSHA256,
    requireOriginal(value: Resource, original: Resource | null, attempted: Date | null) {
      if (
        !attempted ||
        value.metadata.name !== decl[kind].name ||
        value.metadata.atespace !== (kind === "template" ? atespace : undefined) ||
        (original &&
          (original.metadata.uid !== value.metadata.uid ||
            original.metadata.version !== value.metadata.version))
      )
        throw new Error(`Native ${label} provisioning resource differs from its original identity`);
      if (kind === "template" && substrateTemplateSHA256(value) !== templateSHA256)
        throw new Error(`Native ${label} template differs from its frozen intent`);
      if (kind === "policy") {
        const parsed = z
          .array(z.object({ role: z.string(), members: z.array(z.string()) }))
          .safeParse(value["bindings"]);
        if (
          !parsed.success ||
          parsed.data.length !== 1 ||
          parsed.data[0]?.role !== "editor" ||
          parsed.data[0].members.length !== 1 ||
          parsed.data[0].members[0] !== editorPrincipal
        )
          throw new Error(`Native ${label} editor grant differs from intent`);
      }
    },
  });
}

type ProvisionBoundInput<T extends BoundNativeProvisioningFacts> = {
  label: string;
  checks: ReturnType<typeof boundNativeProvisioningChecks>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  projectID?: string;
  sharedAtespace?: boolean;
  read(): Promise<T>;
  authorize(): Promise<unknown>;
  dispatch(kind: Kind): Promise<unknown>;
  reject(kind: Kind): Promise<unknown>;
  remember(kind: Kind, value: Resource): Promise<unknown>;
};

async function createOneBoundResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  check: ReturnType<ReturnType<typeof boundNativeProvisioningChecks>>,
  creator: SubstrateCall,
  row: T,
  rememberVal: (v: Resource) => Resource,
): Promise<T> {
  if (kind !== "policy")
    invalidateVerifiedSubstrateMetadata(
      check.atespace,
      kind === "template" ? check.name : undefined,
    );
  try {
    const created = boundNativeProvisioningResource.parse(
      await creator(check.createMethod, check.createRequest),
    );
    check.requireOriginal(created, row[kind], row[`${kind}AttemptedAt`]);
    await input.remember(kind, rememberVal(created));
  } catch (error) {
    if (boundNativeCreateRejected(error)) await input.reject(kind);
    throw error;
  }
  return input.read();
}

async function ensureProjectSharedResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  initial: T,
): Promise<{ row: T; observed: Resource }> {
  let row = initial;
  const check = input.checks(kind);
  const rememberVal = (v: Resource) => (kind === "template" ? { metadata: v.metadata } : v);
  const creator = kind === "template" ? input.editor : input.owner;
  const observer = kind === "template" || row.policy ? input.editor : input.owner;
  const singleflightKey =
    kind === "template"
      ? `project-template:${check.atespace}:${check.name}`
      : `project-atespace:${input.projectID ?? check.atespace}`;

  const actual = await withRuntimeSingleflight(singleflightKey, async (): Promise<Resource> => {
    const existing = await absentBoundNativeResource(observer, check.getMethod, check.getRequest);
    if (existing) return boundNativeProvisioningResource.parse(existing);
    if (!row[`${kind}AttemptedAt`]) {
      await input.authorize();
      await input.dispatch(kind);
      row = await input.read();
    }
    if (kind !== "policy")
      invalidateVerifiedSubstrateMetadata(
        check.atespace,
        kind === "template" ? check.name : undefined,
      );
    try {
      return boundNativeProvisioningResource.parse(
        await creator(check.createMethod, check.createRequest),
      );
    } catch (error) {
      if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") {
        return boundNativeProvisioningResource.parse(
          await observer(check.getMethod, check.getRequest),
        );
      }
      if (error instanceof SubstrateRPCError && error.code === "InvalidArgument") {
        await input.reject(kind);
      }
      throw error;
    }
  });

  if (!row[`${kind}AttemptedAt`]) {
    await input.authorize();
    await input.dispatch(kind);
    row = await input.read();
  }
  check.requireOriginal(actual, row[kind], row[`${kind}AttemptedAt`]);
  if (!row[kind]) {
    await input.remember(kind, rememberVal(actual));
    row = await input.read();
  }
  return { row, observed: actual };
}

async function provisionOneBoundResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  initial: T,
): Promise<{ row: T; observed: Resource }> {
  let row = initial;
  const check = input.checks(kind);
  const projectShared =
    (kind !== "template" && check.atespace.startsWith("proj-")) ||
    (kind === "template" && check.name.startsWith("tpl-"));
  if (projectShared) return ensureProjectSharedResource(input, kind, initial);
  const isShared = Boolean(input.sharedAtespace && kind !== "template");
  const rememberVal = (v: Resource) => (kind === "template" ? { metadata: v.metadata } : v);
  if (!row[`${kind}AttemptedAt`]) {
    const creator = kind === "template" ? input.editor : input.owner;
    if (!isShared && (await absentBoundNativeResource(creator, check.getMethod, check.getRequest)))
      throw new Error(`Preexisting native ${input.label} resource was not adopted`);
    await input.authorize();
    await input.dispatch(kind);
    row = await input.read();
    if (!isShared)
      row = await createOneBoundResource(input, kind, check, creator, row, rememberVal);
  }
  const observer = isShared || kind === "template" || row.policy ? input.editor : input.owner;
  const actual = boundNativeProvisioningResource.parse(
    await observer(check.getMethod, check.getRequest),
  );
  check.requireOriginal(actual, row[kind], row[`${kind}AttemptedAt`]);
  if (!row[kind]) {
    await input.remember(kind, rememberVal(actual));
    row = await input.read();
  }
  return { row, observed: actual };
}

export async function provisionBoundNativeResources<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
): Promise<T> {
  let row = await input.read();
  const observed: Partial<Record<Kind, Resource>> = {};
  for (const kind of boundNativeProvisioningKinds) {
    if (row[`${kind}Rejected`])
      throw new Error(
        `Native ${input.label} Create was rejected; foreign resources are never adopted`,
      );
    const result = await provisionOneBoundResource(input, kind, row);
    row = result.row;
    observed[kind] = result.observed;
  }
  const space = observed.atespace;
  const templateCheck = input.checks("template");
  const parsedTemplate = observed.template
    ? verifiedSubstrateTemplateSchema.safeParse(observed.template)
    : null;
  if (space && parsedTemplate?.success) {
    setCachedVerifiedProfile(
      {
        atespace: templateCheck.atespace,
        templateName: parsedTemplate.data.metadata.name,
        templateVersion: parsedTemplate.data.metadata.version,
        atespaceUID: space.metadata.uid,
        templateUID: parsedTemplate.data.metadata.uid,
        templateSHA256: templateCheck.templateSHA256,
      },
      parsedTemplate.data,
    );
  }
  return row;
}

export async function verifyRetainedWorkspaceResources(
  editor: SubstrateCall,
  atespace: string,
  editorPrincipal: string,
  templateSHA256: string,
  original: BoundNativeProvisioningFacts,
  options?: { sharedAtespace?: boolean; templateName?: string },
) {
  const templateName = options?.templateName ?? original.template?.metadata.name ?? "runtime";
  const checks = boundNativeProvisioningChecks(
    "Workspace",
    atespace,
    editorPrincipal,
    { metadata: { name: templateName } },
    templateSHA256,
    Boolean(options?.sharedAtespace),
  );
  const profileKey =
    original.atespace &&
    original.template &&
    original.atespaceAttemptedAt &&
    original.templateAttemptedAt
      ? {
          atespace,
          templateName,
          templateVersion: original.template.metadata.version,
          atespaceUID: original.atespace.metadata.uid,
          templateUID: original.template.metadata.uid,
          templateSHA256,
        }
      : null;
  const profileCached = profileKey !== null && getCachedVerifiedProfile(profileKey) !== undefined;
  const kindsToVerify: readonly Kind[] = profileCached ? ["policy"] : boundNativeProvisioningKinds;
  const verified: Partial<Record<Kind, Resource>> = {};
  await Promise.all(
    kindsToVerify.map(async (kind) => {
      const check = checks(kind);
      const actual = boundNativeProvisioningResource.parse(
        await editor(check.getMethod, check.getRequest),
      );
      check.requireOriginal(actual, original[kind], original[`${kind}AttemptedAt`]);
      verified[kind] = actual;
    }),
  );
  if (!profileCached && profileKey && verified.atespace && verified.template) {
    const parsedTemplate = verifiedSubstrateTemplateSchema.safeParse(verified.template);
    if (parsedTemplate.success) setCachedVerifiedProfile(profileKey, parsedTemplate.data);
  }
}

export async function provisionAndPrepareBoundResources<T extends BoundNativeProvisioningFacts>(
  sql: SubstrateDatabase["client"],
  options: {
    label: "Workspace" | "Verification" | "isolated";
    atespace: string;
    projectID?: string;
    sharedAtespace?: boolean;
    editorPrincipal: string;
    template: ReturnType<typeof renderSubstrateTemplate>;
    templateSHA256: string;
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
    ...(options.projectID ? { projectID: options.projectID } : {}),
    ...(options.sharedAtespace ? { sharedAtespace: true } : {}),
    authorize: options.authorize,
    read: options.read,
    dispatch: (k) =>
      patchProvisionResourceIn(
        sql,
        options.identity,
        k,
        query`jsonb_build_object('attemptedAt', to_jsonb(now()))`,
      ),
    reject: (k) =>
      patchProvisionResourceIn(sql, options.identity, k, query`'{"rejected":true}'::jsonb`),
    remember: (k, v) =>
      patchProvisionResourceIn(
        sql,
        options.identity,
        k,
        query`jsonb_build_object('value', ${JSON.stringify(v)}::text::jsonb)`,
      ),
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
  if (updated.length !== 1) return provisioned;
  return { ...provisioned, intent: { ...provisioned.intent, sourceTag } };
}

export async function provisionOwnedSubstrateAttempt<
  Intent extends { configuration: SubstrateWorkspaceConfiguration; templateSHA256: string },
  Scope,
  Row extends BoundNativeProvisioningFacts,
>(
  sql: SubstrateDatabase["client"],
  opts: {
    label: "Verification" | "isolated";
    dbError: string;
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
  await assertCurrentSubstrateDatabase(sql, opts.config.database, opts.dbError);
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
    label: opts.label,
    atespace: substrateAtespaceName(selected.projectID, selected.atespace),
    projectID: selected.projectID,
    ...(selected.atespace ? { sharedAtespace: true } : {}),
    editorPrincipal: selected.editorPrincipal,
    template: plan.template,
    templateSHA256: plan.intent.templateSHA256,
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
