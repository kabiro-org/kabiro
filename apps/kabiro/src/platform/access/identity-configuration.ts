import { and, eq, ne, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import {
  emergencyAdministratorID,
  type IdentityPolicy,
  type IdentityPolicyStatus,
} from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { authSession, installationSetting } from "#db/schema";
import {
  type IdentityConfiguration,
  type IdentityConfigurationView,
  identityConfiguration,
  identityConfigurationWrite,
  identityMetadata,
} from "#domain/identity";
import { CommandError } from "../../shared/command-error";
import { createOpenBaoKV } from "../secrets/openbao";
import { logFailure } from "../server/failure-log";
import { requireSystemManagerIn } from "./authority";

const IDENTITY_CONFIGURATION_KEY = "identity_configuration";

const storedIdentity = z
  .object({
    commandID: z.uuid(),
    fingerprint: z.string().optional(),
    configuration: identityConfiguration,
  })
  .strict();
type StoredIdentity = z.output<typeof storedIdentity>;
type SecretStore = {
  configured: boolean;
  read(key: string, schema: typeof storedIdentity): Promise<StoredIdentity | undefined>;
  create(
    key: string,
    value: StoredIdentity & { fingerprint: string },
    schema: typeof storedIdentity,
  ): Promise<void>;
};

type ActiveSettingPayload = {
  version: number;
  setupId: string;
  secretKey: string;
  metadata: ReturnType<typeof identityMetadata>;
  activatedBy: string;
  activatedAt: string;
};

const discoverySchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
});

async function verifyOIDCDiscovery(issuer: string): Promise<void> {
  const base = issuer.replace(/\/$/, "");
  let response: Response;
  try {
    response = await fetch(`${base}/.well-known/openid-configuration`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new CommandError(
      "unavailable",
      "Could not reach the identity provider discovery endpoint",
    );
  }
  if (!response.ok)
    throw new CommandError("invalid", "Identity provider discovery endpoint returned an error");
  const parsed = discoverySchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success || parsed.data.issuer.replace(/\/$/, "") !== base)
    throw new CommandError("invalid", "Identity provider discovery metadata is invalid");
}

function parseActivePayload(payload: unknown): ActiveSettingPayload | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const r = payload as Partial<ActiveSettingPayload>;
  return typeof r.version === "number" &&
    typeof r.setupId === "string" &&
    typeof r.secretKey === "string" &&
    r.metadata &&
    typeof r.metadata === "object"
    ? (r as ActiveSettingPayload)
    : undefined;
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
  _signingKey: string,
  secrets: SecretStore = createOpenBaoKV(),
  allowedOrigins: readonly string[] = [],
  options: {
    onSessionsInvalidated?: () => void | Promise<void>;
    isCacheBacked?: () => boolean;
  } = {},
) {
  let active = createKabiroAuth(database);
  let activeVersion = 0;
  let recoveringActive = false;
  let cached: { setting: ActiveSettingPayload | undefined } | undefined;

  const isCacheBacked = () => Boolean(options.isCacheBacked?.());
  const invalidate = () => {
    cached = undefined;
  };

  async function notifySessionsInvalidated() {
    try {
      await options.onSessionsInvalidated?.();
    } catch (cause) {
      logFailure("Session invalidation listener failed", cause);
    }
  }

  async function readCurrentSetting() {
    const [row] = await database.db
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, IDENTITY_CONFIGURATION_KEY));
    return parseActivePayload(row?.payload);
  }

  async function applyActiveConfiguration(current: ActiveSettingPayload) {
    try {
      const value = await secrets.read(current.secretKey, storedIdentity);
      if (!value || value.commandID !== current.setupId)
        throw new CommandError(
          "unavailable",
          "Protected sign-in configuration does not match its save",
        );
      const next = createKabiroAuth(database, policy(value.configuration));
      if (current.version >= activeVersion) {
        active = next;
        activeVersion = current.version;
        recoveringActive = false;
      }
    } catch {
      // Protected-store outage must not become local password fallback or block emergency admin.
      if (current.version >= activeVersion) {
        active = createKabiroAuth(database, {
          sessionDays: current.metadata.sessionDays,
          emergencyOnly: true,
        });
        activeVersion = current.version;
        recoveringActive = true;
      }
    }
  }

  async function refresh(): Promise<ActiveSettingPayload | undefined> {
    if (isCacheBacked() && cached && !recoveringActive) return cached.setting;
    const current = await readCurrentSetting();
    if (current && (current.version !== activeVersion || recoveringActive))
      await applyActiveConfiguration(current);
    if (isCacheBacked() && !recoveringActive) cached = { setting: current };
    return current;
  }

  type ActiveAuth = ReturnType<typeof createKabiroAuth>;
  function delegate<
    K extends {
      [P in keyof ActiveAuth]: ActiveAuth[P] extends (...args: never[]) => unknown ? P : never;
    }[keyof ActiveAuth],
  >(method: K) {
    return async (
      ...args: Parameters<ActiveAuth[K]>
    ): Promise<Awaited<ReturnType<ActiveAuth[K]>>> => {
      await refresh();
      return (
        active[method] as (
          ...inner: Parameters<ActiveAuth[K]>
        ) => Promise<Awaited<ReturnType<ActiveAuth[K]>>>
      )(...args);
    };
  }

  async function buildView(): Promise<IdentityConfigurationView> {
    const current = await refresh();
    const metadata = current?.metadata ?? {
      mode: "local" as const,
      sessionDays: 7,
      directoryEnabled: false,
      directorySubjectClaim: "oid",
    };
    return {
      version: current?.version ?? 0,
      mode: metadata.mode,
      sessionDays: metadata.sessionDays,
      issuer: metadata.issuer ?? null,
      clientID: metadata.clientID ?? null,
      domain: metadata.domain ?? null,
      directoryEnabled: metadata.directoryEnabled,
      storeConfigured: secrets.configured,
    };
  }

  return {
    async bootstrap() {
      await active.bootstrap();
      await refresh();
    },
    async handler(request: Request) {
      await refresh();
      const response = await active.auth.handler(request);
      if (
        new URL(request.url).pathname === "/api/auth/sign-out" &&
        request.method === "POST" &&
        response.status >= 200 &&
        response.status < 300
      )
        await notifySessionsInvalidated();
      return response;
    },
    session: delegate("session"),
    mcpDiscovery: delegate("mcpDiscovery"),
    mcpResourceMetadata: delegate("mcpResourceMetadata"),
    mcpSession: delegate("mcpSession"),
    mcpConsentDetails: delegate("mcpConsentDetails"),
    mcpConsent: delegate("mcpConsent"),
    requireFresh: delegate("requireFresh"),
    ensureForgeClient: delegate("ensureForgeClient"),
    discovery: delegate("discovery"),
    createManagedUser: delegate("createManagedUser"),
    changePassword: delegate("changePassword"),
    get policy(): IdentityPolicyStatus {
      return active.policy;
    },
    async currentPolicy() {
      await refresh();
      return active.policy;
    },
    async view(userID: string) {
      await requireSystemManagerIn(database.client, userID);
      return buildView();
    },
    async save(userID: string, value: z.output<typeof identityConfigurationWrite>) {
      await requireSystemManagerIn(database.client, userID);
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
      if (input.configuration.mode === "oidc" && input.configuration.issuer)
        await verifyOIDCDiscovery(input.configuration.issuer);
      const existing = await readCurrentSetting();
      if (existing?.setupId === input.commandID)
        throw new CommandError("conflict", "Sign-in save identity was reused");
      if ((existing?.version ?? 0) !== input.version)
        throw new CommandError("conflict", "Sign-in settings changed. Reload before saving");

      // Validate the Better Auth policy before publishing.
      createKabiroAuth(database, policy(input.configuration));

      const secretKey = `identity/${input.commandID}`;
      await secrets.create(
        secretKey,
        { commandID: input.commandID, fingerprint: "", configuration: input.configuration },
        storedIdentity,
      );

      const activatedPayload: ActiveSettingPayload = {
        version: input.version + 1,
        setupId: input.commandID,
        secretKey,
        metadata: identityMetadata(input.configuration),
        activatedBy: userID,
        activatedAt: new Date().toISOString(),
      };
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [published] =
          input.version === 0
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
                    typedSQL`(${installationSetting.payload}->>'version')::bigint = ${input.version}`,
                  ),
                )
                .returning({ key: installationSetting.key });
        if (!published)
          throw new CommandError("conflict", "Sign-in settings changed. Reload before saving");
        // Existing password sessions cannot become a bypass for newly enabled company SSO.
        await db
          .delete(authSession)
          .where(
            or(
              ne(authSession.userId, emergencyAdministratorID),
              eq(authSession.loginMethod, "identity-test"),
            ),
          );
        await notifyInvalidation(db, { kind: "setting", key: "identity_configuration" });
      });

      invalidate();
      await refresh();
      await notifySessionsInvalidated();
      return buildView();
    },
    invalidate,
  };
}
