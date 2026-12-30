import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const MAX_PLAINTEXT_BYTES = 3_900;
const RECORD_SIZE = 4_096;
const VAPID_TTL_SECONDS = 12 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;

const STANDARD_PUSH_HOST_SUFFIXES: readonly string[] = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "web.push.apple.com",
  ".push.apple.com",
  ".notify.windows.com",
  ".wns.windows.com",
];

export type VapidKeyPair = {
  readonly publicKey: string;
  readonly privateKey: KeyObject;
  readonly subject: string;
};

export type WebPushSubscriptionRecord = {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
};

export type WebPushPayload = {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly tag: string;
  readonly badgeCount?: number | undefined;
};

export type WebPushSendResult =
  | { readonly status: "sent"; readonly statusCode: number }
  | { readonly status: "gone"; readonly statusCode: number }
  | { readonly status: "failed"; readonly statusCode: number; readonly reason: string };

export type WebPushFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type WebPushLookup = (hostname: string) => Promise<readonly { address: string }[]>;

export const encodeBase64Url = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64url");

export const decodeBase64Url = (value: string): Buffer => Buffer.from(value, "base64url");

const bytesToBigInt = (bytes: Uint8Array): bigint =>
  BigInt(`0x${Buffer.from(bytes).toString("hex")}`);

function isPrivateOrLocalAddress(address: string): boolean {
  const lower = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  )
    return true;
  const ipVersion = isIP(lower);
  if (ipVersion === 4) {
    const [a = 0, b = 0] = lower.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (ipVersion === 6) {
    return (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff") ||
      lower.startsWith("::ffff:")
    );
  }
  return false;
}

function matchesAllowedPushHost(
  hostname: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (!lower || isIP(lower) !== 0 || isPrivateOrLocalAddress(lower)) return false;
  const extra = (env["KABIRO_PUSH_ALLOWED_HOSTS"] ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
  for (const rule of [...STANDARD_PUSH_HOST_SUFFIXES, ...extra]) {
    if (rule.startsWith(".")) {
      if (lower.endsWith(rule) && lower.length > rule.length) return true;
    } else if (lower === rule) {
      return true;
    }
  }
  return false;
}

export function validatePushEndpoint(
  raw: string,
  env: Record<string, string | undefined> = process.env,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Push subscription endpoint must be a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("Push subscription endpoint must use HTTPS");
  if (url.username || url.password)
    throw new Error("Push subscription endpoint must not include credentials");
  if (url.port && url.port !== "443")
    throw new Error("Push subscription endpoint must use standard HTTPS port 443");
  if (!matchesAllowedPushHost(url.hostname, env))
    throw new Error("Push subscription endpoint host is not a supported browser push service");
  return url;
}

export async function assertPublicPushResolution(
  hostname: string,
  lookupImpl: WebPushLookup = (host) => lookup(host, { all: true }),
): Promise<void> {
  const records = await lookupImpl(hostname);
  if (!records.length) throw new Error("Push service host did not resolve");
  for (const record of records) {
    if (isPrivateOrLocalAddress(record.address))
      throw new Error("Push service host resolved to a non-public address");
  }
}

export function validatePushSubscriptionKeys(
  p256dh: string,
  auth: string,
): {
  readonly uaPublic: Buffer;
  readonly authSecret: Buffer;
} {
  const uaPublic = decodeBase64Url(p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04)
    throw new Error("Push subscription p256dh key must be an uncompressed P-256 public key");
  const authSecret = decodeBase64Url(auth);
  if (authSecret.length !== 16) throw new Error("Push subscription auth secret must be 16 bytes");
  return { uaPublic, authSecret };
}

function buildP256KeyPair(privBytes: Uint8Array, subject: string): VapidKeyPair {
  if (privBytes.length !== 32) throw new Error("VAPID private key must be 32 bytes");
  const scalar = bytesToBigInt(privBytes);
  if (scalar <= 0n || scalar >= P256_ORDER)
    throw new Error("VAPID private key is outside P-256 scalar range");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privBytes));
  const pubBytes = ecdh.getPublicKey(undefined, "uncompressed");
  const privateKey = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: encodeBase64Url(pubBytes.subarray(1, 33)),
      y: encodeBase64Url(pubBytes.subarray(33, 65)),
      d: encodeBase64Url(privBytes),
    },
  });
  return {
    publicKey: encodeBase64Url(pubBytes),
    privateKey,
    subject,
  };
}

function resolveVapidSubject(kabiroOrigin: string, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed && /^(?:https:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  try {
    const u = new URL(kabiroOrigin);
    if (u.protocol === "https:") return u.origin;
  } catch {}
  return "mailto:notifications@kabiro.local";
}

export function deriveVapidKeyPair(
  signingSecret: string,
  kabiroOrigin: string,
  env: Record<string, string | undefined> = process.env,
): VapidKeyPair {
  const subject = resolveVapidSubject(kabiroOrigin, env["KABIRO_VAPID_SUBJECT"]);
  const envPriv = env["KABIRO_VAPID_PRIVATE_KEY"]?.trim();
  const envPub = env["KABIRO_VAPID_PUBLIC_KEY"]?.trim();
  if (envPriv) {
    const pair = buildP256KeyPair(decodeBase64Url(envPriv), subject);
    if (envPub && pair.publicKey !== envPub)
      throw new Error("KABIRO_VAPID_PUBLIC_KEY does not match KABIRO_VAPID_PRIVATE_KEY");
    return pair;
  }
  for (let counter = 0; counter < 16; counter++) {
    const candidate = new Uint8Array(
      hkdfSync(
        "sha256",
        Buffer.from(signingSecret, "utf8"),
        Buffer.from("kabiro-web-push-vapid-v1", "utf8"),
        Buffer.from(`p256-private-key:${counter}`, "utf8"),
        32,
      ),
    );
    const scalar = bytesToBigInt(candidate);
    if (scalar > 0n && scalar < P256_ORDER) return buildP256KeyPair(candidate, subject);
  }
  throw new Error("Failed to derive VAPID P-256 key pair");
}

export function createVapidAuthorizationHeader(
  audience: string,
  keyPair: VapidKeyPair,
  nowSeconds = Math.floor(Date.now() / 1_000),
): string {
  const header = encodeBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = encodeBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: nowSeconds + VAPID_TTL_SECONDS,
        sub: keyPair.subject,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: keyPair.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${encodeBase64Url(signature)}, k=${keyPair.publicKey}`;
}

export function encryptWebPushPayload(plaintext: Uint8Array, p256dh: string, auth: string): Buffer {
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES)
    throw new Error("Web push payload exceeds maximum size");
  const { uaPublic, authSecret } = validatePushSubscriptionKeys(p256dh, auth);
  const asEcdh = createECDH("prime256v1");
  asEcdh.generateKeys();
  const asPublic = asEcdh.getPublicKey(undefined, "uncompressed");
  const ecdhSecret = asEcdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  );
  const nonce = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
  );

  const recordPlaintext = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(recordPlaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);

  return Buffer.concat([header, asPublic, ciphertext, authTag]);
}

export async function sendWebPush(
  subscription: WebPushSubscriptionRecord,
  payload: WebPushPayload,
  keyPair: VapidKeyPair,
  options?: {
    readonly fetchImpl?: WebPushFetch;
    readonly lookupImpl?: WebPushLookup;
    readonly signal?: AbortSignal;
  },
): Promise<WebPushSendResult> {
  const endpointURL = validatePushEndpoint(subscription.endpoint);
  await assertPublicPushResolution(endpointURL.hostname, options?.lookupImpl);
  const body = encryptWebPushPayload(
    Buffer.from(JSON.stringify(payload), "utf8"),
    subscription.p256dh,
    subscription.auth,
  );
  const authorization = createVapidAuthorizationHeader(endpointURL.origin, keyPair);
  const timeoutSignal = AbortSignal.timeout(PUSH_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await (options?.fetchImpl ?? fetch)(endpointURL.href, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "normal",
    },
    body: new Uint8Array(body),
    redirect: "error",
    signal,
  });
  await response.body?.cancel().catch(() => {});
  if (response.status >= 200 && response.status < 300)
    return { status: "sent", statusCode: response.status };
  if (response.status === 404 || response.status === 410)
    return { status: "gone", statusCode: response.status };
  return {
    status: "failed",
    statusCode: response.status,
    reason: `Push service returned HTTP ${response.status}`,
  };
}
