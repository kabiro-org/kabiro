import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";

export type DeployOidcDiscoveryDocument = {
  issuer: string;
  jwks_uri: string;
  response_types_supported: string[];
  subject_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
  claims_supported: string[];
};

export type DeployOidcJwksDocument = {
  keys: Array<Record<string, unknown>>;
};

export type KabiroDeployOidcIssuer = {
  readonly issuerUrl: string;
  readonly publicHttpsReady: boolean;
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

export function createKabiroDeployOidcIssuer(options: {
  kabiroOrigin: string;
}): KabiroDeployOidcIssuer {
  const cleanOrigin = options.kabiroOrigin.replace(/\/+$/, "");
  const issuerUrl = `${cleanOrigin}/api/deploy-oidc`;
  const publicHttpsReady = isPublicHttpsOrigin(cleanOrigin);

  let cachedKeys:
    | {
        privateKey: KeyObject;
        publicJwk: Record<string, unknown>;
        kid: string;
      }
    | undefined;

  function ensureKeys() {
    if (cachedKeys) return cachedKeys;
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const rawJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const kid = createHash("sha256")
      .update(`${String(rawJwk["n"] ?? "")}.${String(rawJwk["e"] ?? "")}`)
      .digest("base64url")
      .slice(0, 16);
    cachedKeys = {
      privateKey,
      kid,
      publicJwk: {
        ...rawJwk,
        kid,
        use: "sig",
        alg: "RS256",
      },
    };
    return cachedKeys;
  }

  return {
    issuerUrl,
    publicHttpsReady,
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
      const { publicJwk } = ensureKeys();
      return { keys: [publicJwk] };
    },
    mintRunnerToken(input) {
      const { privateKey, kid } = ensureKeys();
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
      const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
      const signer = createSign("RSA-SHA256");
      signer.update(signingInput);
      signer.end();
      const signature = base64Url(signer.sign(privateKey));
      return `${signingInput}.${signature}`;
    },
  };
}
