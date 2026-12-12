import {
  createHash,
  createPrivateKey,
  createSign,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const storedDeployTargetSecret = z
  .object({
    providerToken: z.string().max(65_536).optional(),
    runtimeSecrets: z
      .array(
        z.object({
          name: z.string().min(1).max(128),
          value: z.string().max(65_536),
        }),
      )
      .max(64)
      .default([]),
  })
  .strict();

export type StoredDeployTargetSecret = z.output<typeof storedDeployTargetSecret>;

export type DeployTargetSecretsStore = {
  readonly configured: boolean;
  read(key: string): Promise<StoredDeployTargetSecret | undefined>;
  create(key: string, value: StoredDeployTargetSecret): Promise<void>;
  renew?(): Promise<void>;
};

export function createOpenBaoDeployTargetSecrets(input?: OpenBaoOptions): DeployTargetSecretsStore {
  return createTypedOpenBaoStore(
    storedDeployTargetSecret,
    (key) => {
      if (!/^deploy-targets\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key)) {
        throw new Error("Invalid deploy target secret identity");
      }
      return key;
    },
    input,
  );
}

const storedDeployOidcKey = z
  .object({
    kid: z.string().min(4).max(64),
    privateKeyPem: z.string().min(64).max(16_384),
    publicJwk: z.record(z.string(), z.unknown()),
    previousPublicJwk: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.string(),
  })
  .strict();

type StoredDeployOidcKey = z.output<typeof storedDeployOidcKey>;

export type DeployOidcKeyStore = {
  readonly configured: boolean;
  read(key: string): Promise<StoredDeployOidcKey | undefined>;
  put(key: string, value: StoredDeployOidcKey): Promise<void>;
  create?(key: string, value: StoredDeployOidcKey): Promise<void>;
};

export function createOpenBaoDeployOidcKeyStore(input?: OpenBaoOptions): DeployOidcKeyStore {
  return createTypedOpenBaoStore(
    storedDeployOidcKey,
    (key) => {
      if (key !== "deploy-oidc/signing-key") {
        throw new Error("Invalid deploy OIDC signing key identity");
      }
      return key;
    },
    input,
  );
}

type DeployOidcDiscoveryDocument = {
  issuer: string;
  jwks_uri: string;
  response_types_supported: string[];
  subject_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
  claims_supported: string[];
};

type DeployOidcJwksDocument = {
  keys: Array<Record<string, unknown>>;
};

export type KabiroDeployOidcIssuer = {
  readonly issuerUrl: string;
  readonly publicHttpsReady: boolean;
  ensureInitialized(): Promise<void>;
  rotateKeys(): Promise<{ kid: string }>;
  subjectForTarget(input: { projectSlug: string; targetSlug: string; environment: string }): string;
  discoveryDocument(): DeployOidcDiscoveryDocument;
  jwksDocument(): DeployOidcJwksDocument;
  mintRunnerToken(input: {
    subject: string;
    audience: string;
    projectId: string;
    targetId: string;
    environment: string;
    expiresInSeconds?: number;
  }): string;
};

const OIDC_KEY_SECRET_PATH = "deploy-oidc/signing-key";

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function isPublicHttpsOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".local")) return false;
    return true;
  } catch {
    return false;
  }
}

type KeyMaterial = {
  privateKey: KeyObject;
  privateKeyPem: string;
  publicJwk: Record<string, unknown>;
  previousPublicJwk?: Record<string, unknown> | undefined;
  kid: string;
};

function generateFreshKeyMaterial(previousPublicJwk?: Record<string, unknown>): KeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const rawJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const kid = createHash("sha256")
    .update(`${String(rawJwk["n"] ?? "")}.${String(rawJwk["e"] ?? "")}`)
    .digest("base64url")
    .slice(0, 16);
  return {
    privateKey,
    privateKeyPem,
    kid,
    publicJwk: {
      ...rawJwk,
      kid,
      use: "sig",
      alg: "RS256",
    },
    ...(previousPublicJwk ? { previousPublicJwk } : {}),
  };
}

export function createKabiroDeployOidcIssuer(options: {
  kabiroOrigin: string;
  keyStore?: DeployOidcKeyStore | undefined;
}): KabiroDeployOidcIssuer {
  const cleanOrigin = options.kabiroOrigin.replace(/\/+$/, "");
  const issuerUrl = `${cleanOrigin}/api/deploy-oidc`;
  const publicHttpsReady = isPublicHttpsOrigin(cleanOrigin);
  const keyStore = options.keyStore;

  let cachedKeys: KeyMaterial | undefined;
  let initPromise: Promise<void> | undefined;

  function ensureKeysSync(): KeyMaterial {
    if (cachedKeys) return cachedKeys;
    if (keyStore?.configured) {
      throw new Error(
        "Deploy OIDC signing key has not been initialized from persistent secret storage",
      );
    }
    cachedKeys = generateFreshKeyMaterial();
    return cachedKeys;
  }

  async function ensureInitialized(): Promise<void> {
    if (cachedKeys) return;
    if (!keyStore?.configured) {
      ensureKeysSync();
      return;
    }
    if (!initPromise) {
      initPromise = (async () => {
        try {
          const persisted = await keyStore.read(OIDC_KEY_SECRET_PATH);
          if (persisted?.privateKeyPem && persisted.publicJwk && persisted.kid) {
            cachedKeys = {
              privateKey: createPrivateKey(persisted.privateKeyPem),
              privateKeyPem: persisted.privateKeyPem,
              kid: persisted.kid,
              publicJwk: persisted.publicJwk,
              ...(persisted.previousPublicJwk
                ? { previousPublicJwk: persisted.previousPublicJwk }
                : {}),
            };
            return;
          }
          const fresh = generateFreshKeyMaterial();
          await keyStore.put(OIDC_KEY_SECRET_PATH, {
            kid: fresh.kid,
            privateKeyPem: fresh.privateKeyPem,
            publicJwk: fresh.publicJwk,
            createdAt: new Date().toISOString(),
          });
          cachedKeys = fresh;
        } finally {
          initPromise = undefined;
        }
      })();
    }
    await initPromise;
  }

  async function rotateKeys(): Promise<{ kid: string }> {
    await ensureInitialized();
    const prev = cachedKeys?.publicJwk;
    const fresh = generateFreshKeyMaterial(prev);
    if (keyStore?.configured) {
      await keyStore.put(OIDC_KEY_SECRET_PATH, {
        kid: fresh.kid,
        privateKeyPem: fresh.privateKeyPem,
        publicJwk: fresh.publicJwk,
        ...(fresh.previousPublicJwk ? { previousPublicJwk: fresh.previousPublicJwk } : {}),
        createdAt: new Date().toISOString(),
      });
    }
    cachedKeys = fresh;
    return { kid: fresh.kid };
  }

  return {
    issuerUrl,
    publicHttpsReady,
    ensureInitialized,
    rotateKeys,
    subjectForTarget({ projectSlug, targetSlug, environment }) {
      return `project:${projectSlug}:target:${targetSlug}:env:${environment}`;
    },
    discoveryDocument() {
      return {
        issuer: issuerUrl,
        jwks_uri: `${issuerUrl}/jwks.json`,
        response_types_supported: ["id_token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        claims_supported: [
          "iss",
          "sub",
          "aud",
          "exp",
          "iat",
          "nbf",
          "jti",
          "kabiro_project_id",
          "kabiro_target_id",
          "kabiro_environment",
        ],
      };
    },
    jwksDocument() {
      const { publicJwk, previousPublicJwk } = ensureKeysSync();
      return {
        keys: previousPublicJwk ? [publicJwk, previousPublicJwk] : [publicJwk],
      };
    },
    mintRunnerToken(input) {
      const { privateKey, kid } = ensureKeysSync();
      const now = Math.floor(Date.now() / 1000);
      const ttl = Math.max(60, Math.min(3600, input.expiresInSeconds ?? 900));
      const header = { alg: "RS256", typ: "JWT", kid };
      const payload = {
        iss: issuerUrl,
        sub: input.subject,
        aud: input.audience,
        iat: now,
        nbf: now - 5,
        exp: now + ttl,
        jti: crypto.randomUUID(),
        kabiro_project_id: input.projectId,
        kabiro_target_id: input.targetId,
        kabiro_environment: input.environment,
      };
      const encodedHeader = base64Url(JSON.stringify(header));
      const encodedPayload = base64Url(JSON.stringify(payload));
      const signingInput = `${encodedHeader}.${encodedPayload}`;
      const signer = createSign("RSA-SHA256");
      signer.update(signingInput);
      signer.end();
      const signature = base64Url(signer.sign(privateKey));
      return `${signingInput}.${signature}`;
    },
  };
}
