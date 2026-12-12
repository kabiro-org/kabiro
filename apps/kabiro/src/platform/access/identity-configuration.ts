import { createHmac } from "node:crypto";
import { and, eq, isNotNull, ne, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import {
  emergencyAdministratorID,
  type IdentityPolicy,
  type IdentityPolicyStatus,
} from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { accountAccess, authSession, installationSetting } from "#db/schema";
import {
  type IdentityConfiguration,
  identityConfiguration,
  identityConfigurationView,
  identityConfigurationWrite,
  identityMetadata,
} from "#domain/identity";
import { CommandError } from "../../shared/command-error";
import { createOpenBaoKV } from "../secrets/openbao";
import { logFailure } from "../server/failure-log";
import { requireActiveAccountIn } from "./authority";

const IDENTITY_CONFIGURATION_KEY = "identity_configuration";
const IDENTITY_CANDIDATES_KEY = "identity_configuration_candidates";
const MAX_SAVED_CANDIDATES = 16;
const MAX_RETAINED_CANDIDATES = 32;

const storedIdentity = z
  .object({ commandID: z.uuid(), fingerprint: z.string(), configuration: identityConfiguration })
  .strict();
type StoredIdentity = z.output<typeof storedIdentity>;
type SecretStore = {
  configured: boolean;
  read(key: string, schema: typeof storedIdentity): Promise<StoredIdentity | undefined>;
  create(key: string, value: StoredIdentity, schema: typeof storedIdentity): Promise<void>;
};
type Setup = {
  id: string;
  baseVersion: number;
  metadata: ReturnType<typeof identityMetadata>;
  fingerprint: string;
  secretKey: string;
  createdBy: string;
  state: "saved" | "active" | "superseded";
  tested: boolean;
  createdAt: string;
};
type IdentityDB = ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>;

function parseCandidatesPayload(payload: unknown): Setup[] {
  if (!payload || typeof payload !== "object" || !("candidates" in payload)) return [];
  const raw = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Setup => Boolean(item) && typeof item === "object");
}

function pruneCandidates(list: readonly Setup[]): Setup[] {
  const kept = list.filter((item) => item.state === "active" || item.state === "saved");
  const supersededBudget = Math.max(0, MAX_RETAINED_CANDIDATES - kept.length);
  const superseded = list
    .filter((item) => item.state === "superseded")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, supersededBudget);
  return [...kept, ...superseded].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
function policy(configuration: IdentityConfiguration): IdentityPolicy {
  return {
    sessionDays: configuration.sessionDays,
    ...(configuration.mode === "oidc" &&
    configuration.issuer &&
    configuration.clientID &&
    configuration.clientSecret &&
    configuration.domain
      ? {
          provider: {
            providerId: "company",
            domain: configuration.domain,
            oidcConfig: {
              issuer: configuration.issuer,
              discoveryEndpoint: `${configuration.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
              pkce: true,
              clientId: configuration.clientID,
              clientSecret: configuration.clientSecret,
              scopes: ["openid", "profile", "email"],
            },
          },
        }
      : {}),
    ...(configuration.directoryToken
      ? {
          directory: {
            token: configuration.directoryToken,
            subjectClaim: configuration.directorySubjectClaim,
          },
        }
      : {}),
  };
}
export function createIdentityConfiguration(
  database: ReturnType<typeof createDatabase>,
  signingKey: string,
  secrets: SecretStore = createOpenBaoKV(),
  allowedOrigins: readonly string[] = [],
  options: { onSessionsInvalidated?: () => void | Promise<void> } = {},
) {
  const REFRESH_TTL_MS = 5_000;
  let active = createKabiroAuth(database);
  let activeVersion = 0;
  let recoveringActive = false;
  let lastRefreshedAt = 0;
  let inflightRefresh: Promise<void> | undefined;
  const candidates = new Map<string, ReturnType<typeof createKabiroAuth>>();
  function invalidateRefreshCache() {
    lastRefreshedAt = 0;
  }
  async function notifySessionsInvalidated() {
    if (!options.onSessionsInvalidated) return;
    try {
      await options.onSessionsInvalidated();
    } catch (cause) {
      logFailure("Session invalidation listener failed", cause);
    }
  }
  async function readCandidates(db: IdentityDB): Promise<Setup[]> {
    const [row] = await db
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY));
    return parseCandidatesPayload(row?.payload);
  }
  async function lockCandidatesIn(db: IdentityDB): Promise<Setup[]> {
    await db
      .insert(installationSetting)
      .values({
        key: IDENTITY_CANDIDATES_KEY,
        state: "active",
        payload: { candidates: [] },
        updatedBy: null,
      })
      .onConflictDoNothing({ target: installationSetting.key });
    const [row] = await db
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY))
      .for("update");
    return parseCandidatesPayload(row?.payload);
  }
  async function writeCandidatesIn(db: IdentityDB, list: readonly Setup[], updatedBy: string) {
    await db
      .update(installationSetting)
      .set({
        state: "active",
        payload: { candidates: pruneCandidates(list) },
        updatedBy,
        updatedAt: typedSQL`now()`,
      })
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY));
  }
  async function manager(sql: DatabaseTransaction, userID: string) {
    await requireActiveAccountIn(sql, userID);
    const [row] = await drizzleTransaction(sql)
      .select({ userId: accountAccess.userId })
      .from(accountAccess)
      .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)))
      .for("share");
    if (!row) throw new CommandError("forbidden", "System Manager access required");
  }
  async function setup(id: string) {
    const list = await readCandidates(database.db);
    const row = list.find((item) => item.id === id);
    if (!row) throw new CommandError("not-found", "Sign-in setup not found");
    return row;
  }
  async function stored(row: Setup) {
    const value = await secrets.read(row.secretKey, storedIdentity);
    if (!value || value.commandID !== row.id || value.fingerprint !== row.fingerprint)
      throw new CommandError(
        "unavailable",
        "Protected sign-in configuration does not match its save",
      );
    return value.configuration;
  }
  async function refresh(force = false) {
    if (
      !force &&
      !recoveringActive &&
      lastRefreshedAt > 0 &&
      Date.now() - lastRefreshedAt < REFRESH_TTL_MS
    )
      return;
    if (!force && inflightRefresh) return inflightRefresh;
    const run = (async () => {
      const [current] = await database.db
        .select({
          version: typedSQL<number>`(${installationSetting.payload}->>'version')::bigint::float8`,
          setupID: typedSQL<string>`${installationSetting.payload}->>'setupId'`,
        })
        .from(installationSetting)
        .where(eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY));
      if (!current || (current.version === activeVersion && !recoveringActive)) {
        lastRefreshedAt = Date.now();
        return;
      }
      const row = await setup(current.setupID);
      try {
        const next = createKabiroAuth(database, policy(await stored(row)));
        if (current.version >= activeVersion) {
          active = next;
          activeVersion = current.version;
          recoveringActive = false;
        }
        lastRefreshedAt = Date.now();
      } catch {
        // A protected-store outage must not become local password fallback or
        // remove the emergency administrator's recovery access.
        if (current.version >= activeVersion) {
          active = createKabiroAuth(database, {
            sessionDays: row.metadata.sessionDays,
            emergencyOnly: true,
          });
          activeVersion = current.version;
          recoveringActive = true;
        }
        lastRefreshedAt = 0;
      }
    })();
    const tracked = run.finally(() => {
      if (inflightRefresh === tracked) inflightRefresh = undefined;
    });
    inflightRefresh = tracked;
    return tracked;
  }
  function registerCandidate(id: string, configuration: IdentityConfiguration) {
    candidates.set(
      id,
      createKabiroAuth(
        database,
        { ...policy(configuration), setupCommandID: id },
        { cookiePrefix: `kabiro-test-${id}` },
      ),
    );
  }
  async function loadCandidate(row: Setup) {
    const configuration = await stored(row);
    if (row.state === "saved") registerCandidate(row.id, configuration);
  }
  async function hydrateSavedCandidates() {
    const rows = (await readCandidates(database.db))
      .filter((row) => row.state === "saved")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, MAX_SAVED_CANDIDATES);
    for (const row of rows) {
      if (candidates.has(row.id)) continue;
      try {
        await loadCandidate(row);
      } catch {
        // Ignore unavailable candidate secrets; active login does not depend on them.
      }
    }
  }
  async function extractSetupCommandID(request: Request) {
    const body: unknown = await request
      .clone()
      .json()
      .catch(() => null);
    if (
      body &&
      typeof body === "object" &&
      "setupCommandID" in body &&
      typeof body.setupCommandID === "string"
    )
      return body.setupCommandID;
    return null;
  }
  async function handleCandidateSSOSignIn(request: Request, setupCommandID: string) {
    const session = await active.session(request);
    if (!session?.systemManager)
      return Response.json({ error: "System Manager access required" }, { status: 403 });
    await active.requireFresh(request);
    const row = await setup(z.uuid().parse(setupCommandID));
    if (row.state !== "saved" || row.createdBy !== session.user.id)
      throw new CommandError("conflict", "This sign-in check is no longer available");
    await loadCandidate(row);
    const candidate = candidates.get(row.id);
    if (!candidate) throw new CommandError("unavailable", "Sign-in check is unavailable");
    return candidate.auth.handler(request);
  }
  async function handleSSOCallback(request: Request) {
    // Native state is bound to the candidate cookie. Never choose a candidate from callback body/query.
    if (await active.matchesOAuthState(request)) return active.auth.handler(request);
    const findMatches = async () => {
      const matched = [];
      for (const entry of candidates)
        if (await entry[1].matchesOAuthState(request)) matched.push(entry);
      return matched;
    };
    let selected = await findMatches();
    if (selected.length === 0) {
      await hydrateSavedCandidates();
      selected = await findMatches();
    }
    if (selected.length === 1 && selected[0]) {
      const row = await setup(selected[0][0]);
      if (row.state !== "saved") throw new CommandError("conflict", "Sign-in setup changed");
      return selected[0][1].auth.handler(request);
    }
    return active.auth.handler(request);
  }
  return {
    async bootstrap() {
      await active.bootstrap();
      await refresh(true);
    },
    async handler(request: Request) {
      await refresh();
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/sign-in/sso" && request.method === "POST") {
        const setupCommandID = await extractSetupCommandID(request);
        if (setupCommandID) return handleCandidateSSOSignIn(request, setupCommandID);
      }
      if (path.startsWith("/api/auth/sso/callback/")) return handleSSOCallback(request);
      const response = await active.auth.handler(request);
      if (
        path === "/api/auth/sign-out" &&
        request.method === "POST" &&
        response.status >= 200 &&
        response.status < 300
      ) {
        await notifySessionsInvalidated();
      }
      return response;
    },
    session: async (request: Request) => {
      await refresh();
      return active.session(request);
    },
    mcpDiscovery: async () => {
      await refresh();
      return active.mcpDiscovery();
    },
    mcpResourceMetadata: async () => {
      await refresh();
      return active.mcpResourceMetadata();
    },
    mcpSession: async (request: Request) => {
      await refresh();
      return active.mcpSession(request);
    },
    mcpConsentDetails: async (request: Request, query: string) => {
      await refresh();
      return active.mcpConsentDetails(request, query);
    },
    mcpConsent: async (request: Request, query: string, accept: boolean, work: boolean) => {
      await refresh();
      return active.mcpConsent(request, query, accept, work);
    },
    requireFresh: async (request: Request) => {
      await refresh();
      return active.requireFresh(request);
    },
    ensureForgeClient: async (headers: Headers, redirectURI: string) => {
      await refresh();
      return active.ensureForgeClient(headers, redirectURI);
    },
    discovery: async () => {
      await refresh();
      return active.discovery();
    },
    createManagedUser: async (input: { name: string; email: string; password: string }) => {
      await refresh();
      return active.createManagedUser(input);
    },
    changePassword: async (
      userID: string,
      sessionID: string,
      input: { currentPassword: string; newPassword: string; confirmPassword: string },
    ) => {
      await refresh();
      return active.changePassword(userID, sessionID, input);
    },
    get policy(): IdentityPolicyStatus {
      return active.policy;
    },
    async currentPolicy(): Promise<IdentityPolicyStatus> {
      await refresh();
      return active.policy;
    },
    async view(userID: string) {
      await database.client.begin((sql) => manager(sql, userID));
      await refresh(true);
      const [current] = await database.db
        .select({ setupID: typedSQL<string>`${installationSetting.payload}->>'setupId'` })
        .from(installationSetting)
        .where(eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY));
      const allCandidates = await readCandidates(database.db);
      const activeSetup = current
        ? allCandidates.find((item) => item.id === current.setupID)
        : undefined;
      if (current && !activeSetup) throw new CommandError("not-found", "Sign-in setup not found");
      const metadata: ReturnType<typeof identityMetadata> = activeSetup
        ? activeSetup.metadata
        : { mode: "local", sessionDays: 7, directoryEnabled: false, directorySubjectClaim: "oid" };
      const rows = allCandidates
        .filter((row) => row.createdBy === userID && row.state === "saved")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_SAVED_CANDIDATES);
      return identityConfigurationView.parse({
        version: activeVersion,
        ...metadata,
        issuer: metadata.issuer ?? null,
        clientID: metadata.clientID ?? null,
        domain: metadata.domain ?? null,
        storeConfigured: secrets.configured,
        candidates: rows.map((row) => ({
          commandID: row.id,
          mode: row.metadata.mode,
          issuer: row.metadata.issuer ?? null,
          state: row.state,
          tested: row.tested,
        })),
      });
    },
    async save(userID: string, value: z.output<typeof identityConfigurationWrite>) {
      const input = identityConfigurationWrite.parse(value);
      if (input.configuration.issuer) {
        const url = new URL(input.configuration.issuer);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !allowedOrigins.includes(url.origin)
        )
          throw new CommandError(
            "forbidden",
            "Use an HTTPS identity-provider origin approved by this installation",
          );
      }
      if (!secrets.configured)
        throw new CommandError("unavailable", "Connect OpenBao before setting up company sign-in");
      const fingerprint = createHmac("sha256", signingKey)
        .update(JSON.stringify(input))
        .digest("hex");
      const metadata = identityMetadata(input.configuration);
      const secretKey = `identity/${input.commandID}`;
      async function assertSavePreconditionsIn(db: IdentityDB, list: readonly Setup[]) {
        if (list.some((item) => item.id === input.commandID))
          throw new CommandError("conflict", "Sign-in save identity was reused");
        const [current] = await db
          .select({
            version: typedSQL<number>`(${installationSetting.payload}->>'version')::bigint::float8`,
          })
          .from(installationSetting)
          .where(eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY));
        if ((current?.version ?? 0) !== input.version)
          throw new CommandError("conflict", "Sign-in settings changed. Reload before saving");
        if (list.filter((item) => item.state === "saved").length >= MAX_SAVED_CANDIDATES)
          throw new CommandError(
            "conflict",
            "Finish an existing sign-in setup before saving another",
          );
      }
      await database.client.begin(async (sql) => {
        await manager(sql, userID);
        const db = drizzleTransaction(sql);
        await assertSavePreconditionsIn(db, await readCandidates(db));
      });
      await secrets.create(
        secretKey,
        { commandID: input.commandID, fingerprint, configuration: input.configuration },
        storedIdentity,
      );
      await database.client.begin(async (sql) => {
        await manager(sql, userID);
        const db = drizzleTransaction(sql);
        const list = await lockCandidatesIn(db);
        await assertSavePreconditionsIn(db, list);
        const created: Setup = {
          id: input.commandID,
          baseVersion: input.version,
          metadata,
          fingerprint,
          secretKey,
          createdBy: userID,
          state: "saved",
          tested: false,
          createdAt: new Date().toISOString(),
        };
        await writeCandidatesIn(db, [...list, created], userID);
      });
      registerCandidate(input.commandID, input.configuration);
      return this.view(userID);
    },
    async activate(userID: string, commandID: string) {
      const row = await setup(commandID);
      const configuration = await stored(row);
      // Build the native configuration before publishing its exact identity.
      createKabiroAuth(database, policy(configuration));
      let activated = false;
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await manager(sql, userID);
        const list = await lockCandidatesIn(db);
        const [current] = await db
          .select({
            version: typedSQL<number>`(${installationSetting.payload}->>'version')::bigint::float8`,
            setupID: typedSQL<string>`${installationSetting.payload}->>'setupId'`,
          })
          .from(installationSetting)
          .where(eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY))
          .for("update");
        if (current?.setupID === commandID) return;
        const target = list.find((item) => item.id === commandID && item.createdBy === userID);
        if (
          target?.state !== "saved" ||
          (current?.version ?? 0) !== target.baseVersion ||
          (configuration.mode === "oidc" && !target.tested)
        )
          throw new CommandError(
            "conflict",
            "Complete the sign-in check before activating this configuration",
          );
        const nextCandidates: Setup[] = list.map((item) => {
          if (item.id === commandID) return { ...item, state: "active" };
          if (item.state === "active") return { ...item, state: "superseded" };
          return item;
        });
        await writeCandidatesIn(db, nextCandidates, userID);
        const activatedPayload = {
          version: target.baseVersion + 1,
          setupId: commandID,
          activatedBy: userID,
          activatedAt: new Date().toISOString(),
        };
        const [published] =
          target.baseVersion === 0
            ? await db
                .insert(installationSetting)
                .values({
                  key: IDENTITY_CONFIGURATION_KEY,
                  state: "active",
                  updatedBy: userID,
                  payload: activatedPayload,
                })
                .onConflictDoNothing()
                .returning({ key: installationSetting.key })
            : await db
                .update(installationSetting)
                .set({
                  state: "active",
                  updatedBy: userID,
                  payload: activatedPayload,
                  updatedAt: typedSQL`now()`,
                })
                .where(
                  and(
                    eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY),
                    typedSQL`(${installationSetting.payload}->>'version')::bigint = ${target.baseVersion}`,
                  ),
                )
                .returning({ key: installationSetting.key });
        if (!published)
          throw new CommandError("conflict", "Sign-in settings changed. Reload before activating");
        // Existing password sessions cannot become a bypass for newly enabled company SSO.
        await db
          .delete(authSession)
          .where(
            or(
              ne(authSession.userId, emergencyAdministratorID),
              eq(authSession.loginMethod, "identity-test"),
            ),
          );
        activated = true;
      });
      invalidateRefreshCache();
      await refresh(true);
      if (activated) await notifySessionsInvalidated();
      return this.view(userID);
    },
  };
}
