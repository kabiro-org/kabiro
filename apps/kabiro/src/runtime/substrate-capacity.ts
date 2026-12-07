import { and, eq, isNull, sql as query } from "drizzle-orm";
import {
  type createDatabase,
  drizzleTransaction,
  withAdvisoryLock,
  withTryAdvisoryLock,
} from "#db/client";
import { operation } from "#db/schema";
import {
  type NativeCapacityNode,
  nativeCapacityAdmittedNodeReady,
  nativeCapacityCandidates,
  nativeCapacityOriginalNode,
  nativeCapacityOwner,
  nativeCapacityReadyReplicas,
  nativeCapacityReservedPoolResources,
  renderNativeCapacityPool,
  requireNativeCapacityBase,
  requireNativeCapacityPool,
  requireNativeCapacitySandbox,
  runNativeCapacityKubernetes,
} from "#runtime-kubernetes/substrate-capacity";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { CommandError } from "../command-error";
import { installationInMaintenance } from "../installation/maintenance";
import type {
  SubstrateCapacityConfiguration,
  SubstrateCapacityResources,
} from "./substrate-capacity-contract";
import {
  assertCandidateFactCompatible,
  assertInstallationIdentityMatches,
  assertSavedWorkerFactMatches,
  type CapacityFact,
  type CapacityIntent,
  collectOriginalBaseReadySlots,
  type InstallationIntent,
  type InstallationPayload,
  indexListedPools,
  type NativeCapacityBase,
  NODE_LIST_SCHEMA,
  pushReadySlots,
  rethrowCapacityObservationError,
  type WorkerCapacityPayload,
  type WorkerCapacityResult,
} from "./substrate-capacity-helpers";

type Database = ReturnType<typeof createDatabase>;
type TransactionDB = ReturnType<typeof drizzleTransaction>;

const CAPACITY_INSTALLATION_KIND = "runtime.capacity_installation";
const CAPACITY_INSTALLATION_SCOPE_TYPE = "installation";
const WORKER_CAPACITY_KIND = "runtime.worker_capacity";
const WORKER_CAPACITY_SCOPE_TYPE = "worker";
const OWNER_HEX_PATTERN = /^[a-f0-9]{32}$/;
const REJECTED_CREATE_PATTERN = /AlreadyExists|Forbidden|Unauthorized|Invalid/;

// Installation capacity only. The native WorkerPool controller creates workers;
// the normal Substrate allocator still places Actors and enforces their budgets.
export function createSubstrateCapacity(
  database: Database,
  config: SubstrateCapacityConfiguration,
  run = runNativeCapacityKubernetes,
) {
  const selector = config.workerSelector;
  const architecture = nativeRuntimeArchitecture(config.runtime);
  const owner = nativeCapacityOwner(selector);
  const labelSelector = Object.entries(selector)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join(",");

  function capacityIdentity(nodeUID: string) {
    return and(
      eq(operation.kind, WORKER_CAPACITY_KIND),
      eq(operation.scopeType, WORKER_CAPACITY_SCOPE_TYPE),
      eq(operation.scopeId, `${owner}:${nodeUID}`),
    );
  }

  async function json(args: readonly string[]) {
    const result = await run(args);
    if (result.exitCode !== 0) throw new Error("Native worker capacity observation is unavailable");
    return JSON.parse(result.stdout);
  }

  async function getPool(intent: CapacityIntent) {
    const result = await run([
      "get",
      "workerpool",
      intent.pool.metadata.name,
      "-n",
      intent.pool.metadata.namespace,
      "--ignore-not-found=true",
      "-o",
      "json",
    ]);
    if (result.exitCode !== 0) {
      throw new Error("Original native capacity WorkerPool observation is unavailable");
    }
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  }

  async function facts(sql = database.client): Promise<CapacityFact[]> {
    const rows = await drizzleTransaction(sql)
      .select({
        payload: operation.payload,
        result: operation.result,
      })
      .from(operation)
      .where(
        and(
          eq(operation.kind, WORKER_CAPACITY_KIND),
          eq(operation.scopeType, WORKER_CAPACITY_SCOPE_TYPE),
          query`${operation.payload}->>'owner'=${owner}`,
        ),
      )
      .orderBy(query`${operation.payload}->>'nodeUid'`);
    return rows.map((row) => {
      const payload = row.payload as WorkerCapacityPayload;
      const result = (row.result ?? {}) as WorkerCapacityResult;
      return {
        nodeUID: payload.nodeUid,
        intent: payload.intent,
        attemptedAt: payload.attemptedAt ?? null,
        rejected: payload.rejected ?? false,
        pool: result.pool ?? null,
      };
    });
  }

  async function persistConfirmedPoolUID(
    targetDB: TransactionDB | Database["db"],
    nodeUID: string,
    poolUID: string,
  ): Promise<void> {
    await targetDB
      .update(operation)
      .set({
        result: { pool: { uid: poolUID } },
        updatedAt: query`now()`,
      })
      .where(
        and(
          capacityIdentity(nodeUID),
          query`(${operation.payload}->>'attemptedAt') IS NOT NULL`,
          isNull(operation.result),
        ),
      );
  }

  async function readOrRecordOriginalInstallation(options: {
    db: TransactionDB;
    installed: { payload: unknown } | undefined;
    currentDatabaseName: string;
    base: NativeCapacityBase;
    baseNamespace: string;
    baseReadyReplicas: number;
    sandboxUID: string;
    nodesInput: unknown;
  }): Promise<InstallationIntent | undefined> {
    let original = options.installed
      ? (options.installed.payload as InstallationPayload).intent
      : undefined;
    const originalNode = nativeCapacityOriginalNode(options.nodesInput, options.base, architecture);
    if (!original && originalNode && options.baseReadyReplicas >= 1) {
      original = {
        database: config.database,
        selector,
        sandboxUID: options.sandboxUID,
        base: {
          uid: options.base.metadata.uid,
          name: options.base.metadata.name,
          namespace: options.baseNamespace,
          workerImage: options.base.spec.workerImage,
        },
        node: originalNode,
      };
      if (
        !OWNER_HEX_PATTERN.test(owner) ||
        original.database !== options.currentDatabaseName ||
        !original.base.uid ||
        !original.node.uid ||
        !original.sandboxUID
      ) {
        throw new Error("Native capacity requires its observed installation identity");
      }
      await options.db.insert(operation).values({
        id: crypto.randomUUID(),
        kind: CAPACITY_INSTALLATION_KIND,
        scopeType: CAPACITY_INSTALLATION_SCOPE_TYPE,
        scopeId: owner,
        idempotencyKey: `${CAPACITY_INSTALLATION_KIND}:${owner}`,
        state: "active",
        payload: { owner, intent: original },
      });
    }
    if (original) {
      assertInstallationIdentityMatches(original, {
        database: config.database,
        selector,
        sandboxUID: options.sandboxUID,
        base: options.base,
        architecture,
      });
    }
    return original;
  }

  async function reconcileSavedWorkerFacts(options: {
    db: TransactionDB;
    saved: CapacityFact[];
    base: NativeCapacityBase;
    sandboxUID: string;
    listedPools: Map<string, unknown>;
    nodesInput: unknown;
    ready: SubstrateCapacityResources[];
  }): Promise<void> {
    for (const row of options.saved) {
      assertSavedWorkerFactMatches(row, {
        database: config.database,
        selector,
        base: options.base,
        sandboxUID: options.sandboxUID,
        architecture,
      });
      if (!row.attemptedAt) continue;
      const actual =
        options.listedPools.get(
          `${row.intent.pool.metadata.namespace}/${row.intent.pool.metadata.name}`,
        ) ?? (await getPool(row.intent));
      if (!actual) {
        throw new Error(
          "Original native capacity WorkerPool is missing; creation is never replayed",
        );
      }
      const observed = requireNativeCapacityPool(
        actual,
        row.intent.pool,
        row.attemptedAt,
        row.pool?.uid,
      );
      if (!row.pool) {
        await persistConfirmedPoolUID(options.db, row.nodeUID, observed.metadata.uid);
      }
      const observedReadyReplicas = nativeCapacityReadyReplicas(observed);
      if (
        observedReadyReplicas >= 1 &&
        nativeCapacityAdmittedNodeReady(options.nodesInput, row.intent.node)
      ) {
        pushReadySlots(options.ready, row.intent.node.resources, observedReadyReplicas);
      }
    }
  }

  async function ensureCandidateFact(options: {
    db: TransactionDB;
    saved: CapacityFact[];
    node: NativeCapacityNode;
    base: NativeCapacityBase;
    sandboxUID: string;
  }): Promise<CapacityFact> {
    const existing = options.saved.find((value) => value.nodeUID === options.node.uid);
    if (existing) {
      assertCandidateFactCompatible(existing, options.node);
      return existing;
    }
    const intent: CapacityIntent = {
      database: config.database,
      selector,
      baseUID: options.base.metadata.uid,
      sandboxUID: options.sandboxUID,
      node: options.node,
      pool: renderNativeCapacityPool(options.base, options.node, selector, crypto.randomUUID()),
    };
    await options.db.insert(operation).values({
      id: crypto.randomUUID(),
      kind: WORKER_CAPACITY_KIND,
      scopeType: WORKER_CAPACITY_SCOPE_TYPE,
      scopeId: `${owner}:${options.node.uid}`,
      idempotencyKey: `${WORKER_CAPACITY_KIND}:${owner}:${options.node.uid}`,
      state: "active",
      payload: {
        owner,
        nodeUid: options.node.uid,
        intent,
        attemptedAt: null,
        rejected: false,
      },
    });
    return { nodeUID: options.node.uid, intent, attemptedAt: null, rejected: false, pool: null };
  }

  async function dispatchWorkerPoolCreate(
    sql: Database["client"],
    db: TransactionDB,
    row: CapacityFact,
  ): Promise<
    | { maintenanceEnabled: true }
    | { maintenanceEnabled: false; actual: unknown; attemptedAt: string }
  > {
    // Keep the existing maintenance row shared through dispatch. Commit
    // creation facts on the normal pool before the external create, so a
    // lost reply remains recoverable even if this observer exits.
    await sql`BEGIN`;
    try {
      const [maintenance] = await db
        .select({ state: operation.state })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "installation.maintenance"),
            eq(operation.idempotencyKey, "installation.maintenance:singleton"),
          ),
        )
        .for("share");
      if (!maintenance) throw new Error("Installation maintenance state is unavailable");
      if (maintenance.state === "enabled") return { maintenanceEnabled: true };

      const [dispatch] = await database.db
        .update(operation)
        .set({
          payload: query`${operation.payload} || jsonb_build_object('attemptedAt', now()::text)`,
          updatedAt: query`now()`,
        })
        .where(
          and(capacityIdentity(row.nodeUID), query`(${operation.payload}->>'attemptedAt') IS NULL`),
        )
        .returning({
          attemptedAt: query<string>`${operation.payload}->>'attemptedAt'`,
        });
      if (!dispatch) throw new Error("Original native capacity dispatch is unsettled");
      row.attemptedAt = dispatch.attemptedAt;

      const result = await run(
        ["create", "-f", "-", "-o", "json"],
        JSON.stringify(row.intent.pool),
      );
      if (result.exitCode !== 0) {
        if (REJECTED_CREATE_PATTERN.test(result.stderr)) {
          await database.db
            .update(operation)
            .set({
              payload: query`${operation.payload} || jsonb_build_object('rejected', true)`,
              updatedAt: query`now()`,
            })
            .where(capacityIdentity(row.nodeUID));
        }
        throw new Error(
          "Native capacity creation outcome is unconfirmed; original names and intent retained",
        );
      }
      const actual = JSON.parse(result.stdout);
      const confirmed = requireNativeCapacityPool(actual, row.intent.pool, row.attemptedAt);
      await persistConfirmedPoolUID(database.db, row.nodeUID, confirmed.metadata.uid);
      row.pool = { uid: confirmed.metadata.uid };
      return { maintenanceEnabled: false, actual, attemptedAt: dispatch.attemptedAt };
    } finally {
      await sql`ROLLBACK`;
    }
  }

  async function admitCandidateNode(options: {
    sql: Database["client"];
    db: TransactionDB;
    saved: CapacityFact[];
    node: NativeCapacityNode;
    base: NativeCapacityBase;
    sandboxUID: string;
    ready: SubstrateCapacityResources[];
  }): Promise<{ maintenanceEnabled: boolean }> {
    const row = await ensureCandidateFact(options);
    if (row.rejected) {
      throw new Error("Native capacity creation was rejected; foreign pools are never adopted");
    }
    let actual = await getPool(row.intent);
    let attemptedAt = row.attemptedAt;
    if (!attemptedAt) {
      if (actual) throw new Error("Preexisting native capacity WorkerPool was not adopted");
      const dispatched = await dispatchWorkerPoolCreate(options.sql, options.db, row);
      if (dispatched.maintenanceEnabled) return { maintenanceEnabled: true };
      actual = dispatched.actual;
      attemptedAt = dispatched.attemptedAt;
    }
    if (!actual) {
      throw new Error("Native capacity creation outcome is unconfirmed; no create was repeated");
    }
    const observed = requireNativeCapacityPool(actual, row.intent.pool, attemptedAt, row.pool?.uid);
    if (!row.pool) {
      await persistConfirmedPoolUID(options.db, row.nodeUID, observed.metadata.uid);
    }
    pushReadySlots(options.ready, row.intent.node.resources, nativeCapacityReadyReplicas(observed));
    return { maintenanceEnabled: false };
  }

  async function ensureLocked(sql: Database["client"]) {
    const db = drizzleTransaction(sql);
    const [currentDatabase] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
    if (currentDatabase?.name !== config.database) {
      throw new Error("Native worker admission database differs from its installation");
    }
    const [poolsInput, sandboxInput] = await Promise.all([
      json(["get", "workerpools", "--all-namespaces", "-l", labelSelector, "-o", "json"]),
      json(["get", "sandboxconfig", config.profile, "-o", "json"]),
    ]);
    const base = requireNativeCapacityBase(poolsInput, selector, architecture);
    const baseNamespace = base.metadata.namespace;
    if (!baseNamespace) throw new Error("Original native WorkerPool namespace is unavailable");
    const sandboxUID = requireNativeCapacitySandbox(sandboxInput);
    const saved = await facts(sql);
    const ready: SubstrateCapacityResources[] = [];
    const [installed] = await db
      .select({ payload: operation.payload })
      .from(operation)
      .where(
        and(
          eq(operation.kind, CAPACITY_INSTALLATION_KIND),
          eq(operation.scopeType, CAPACITY_INSTALLATION_SCOPE_TYPE),
          eq(operation.scopeId, owner),
        ),
      );
    const baseReadyReplicas = nativeCapacityReadyReplicas(base);
    if (
      !installed &&
      saved.length === 0 &&
      !base.spec.template.nodeSelector["kubernetes.io/hostname"]
    ) {
      // Official multi-node Substrate topology: an operator-managed multi-replica
      // WorkerPool (scheduled across nodes by Kubernetes / Cluster Autoscaler) does
      // not need cluster-wide Pod scraping or Kabiro-created per-node WorkerPools.
      pushReadySlots(ready, nativeCapacityReservedPoolResources(base), baseReadyReplicas);
      return { ready, refused: [] };
    }

    const [nodesInput, podsInput] = await Promise.all([
      json(["get", "nodes", "-o", "json"]),
      json([
        "get",
        "pods",
        "--all-namespaces",
        "--field-selector=status.phase!=Succeeded,status.phase!=Failed",
        "-o",
        "json",
      ]),
    ]);
    const original = await readOrRecordOriginalInstallation({
      db,
      installed,
      currentDatabaseName: currentDatabase.name,
      base,
      baseNamespace,
      baseReadyReplicas,
      sandboxUID,
      nodesInput,
    });
    collectOriginalBaseReadySlots(ready, original, base, baseReadyReplicas, nodesInput);

    await reconcileSavedWorkerFacts({
      db,
      saved,
      base,
      sandboxUID,
      listedPools: indexListedPools(poolsInput),
      nodesInput,
      ready,
    });

    // Existing pools keep their admitted budgets. Only never-dispatched node
    // intents participate in fresh node/Pod resource admission again.
    const nodes = NODE_LIST_SCHEMA.parse(nodesInput);
    const discovered = nativeCapacityCandidates(
      {
        items: nodes.items.filter(
          (node) => !saved.some((row) => row.nodeUID === node.metadata.uid && row.attemptedAt),
        ),
      },
      podsInput,
      architecture,
    );
    for (const node of discovered.candidates) {
      const outcome = await admitCandidateNode({
        sql,
        db,
        saved,
        node,
        base,
        sandboxUID,
        ready,
      });
      if (outcome.maintenanceEnabled) return { ready: [], refused: discovered.refused };
    }
    return { ready, refused: discovered.refused };
  }

  async function ensure(waitForLock = false) {
    if (await installationInMaintenance(database)) return { ready: [], refused: [] };
    const runLocked = async (sql: Database["client"]) => {
      try {
        return await ensureLocked(sql);
      } catch (cause) {
        rethrowCapacityObservationError(cause);
      }
    };
    // Share the installation's existing worker-create admission lock. Background
    // sweeps skip when busy; active starts wait for the lock instead of falsely
    // failing with empty capacity during concurrent starts.
    if (waitForLock) {
      return withAdvisoryLock(database, "kabiro-substrate-capacity", runLocked);
    }
    const result = await withTryAdvisoryLock(database, "kabiro-substrate-capacity", runLocked);
    return result.acquired ? result.value : { ready: [], refused: [] };
  }

  return {
    ensure: () => ensure(false),
    async requireReady(resources: SubstrateCapacityResources) {
      const observed = await ensure(true);
      if (
        !observed.ready.some(
          (worker) =>
            worker.cpuMilli >= resources.cpuMilli && worker.memoryMiB >= resources.memoryMiB,
        )
      ) {
        throw new CommandError(
          "unavailable",
          "Additional native capacity is preparing or unavailable. No new runtime was started.",
        );
      }
    },
  };
}
