import { describe, expect, test } from "bun:test";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import { extractBearerToken, hashPersonalAccessToken } from "./session-access";
import * as policy from "./policy";
import { kabiroSigningSecret } from "./signing-secret";

describe("PAT, password policy, session rules, and signing secret", () => {
  const ssoProvider: NonNullable<policy.IdentityPolicy["provider"]> = {
    providerId: "company",
    domain: "company.test",
    oidcConfig: {
      issuer: "https://id.test",
      discoveryEndpoint: "https://id.test/.well-known/openid-configuration",
      clientId: "k",
      clientSecret: "s",
      pkce: true,
      scopes: ["openid", "profile", "email"],
    },
  };
  const regular = "01994a7d-0000-7000-8000-000000000002";
  const maxAge = 24 * 60 * 60_000;

  test("PAT bearer extraction, SHA-256 digest, password bounds, and signing secret", () => {
    const tok = "kabiro_pat_0123456789abcdef0123456789abcdef";
    const mk = (auth?: string) =>
      new Request(
        "https://kabiro.example/api/mcp",
        auth ? { headers: { authorization: auth } } : {},
      );
    expect([
      extractBearerToken(mk(`Bearer ${tok}`)),
      extractBearerToken(mk("Bearer other")),
      extractBearerToken(mk()),
    ]).toEqual([tok, null, null]);
    expect([hashPersonalAccessToken(tok).length, hashPersonalAccessToken(tok)]).toEqual([
      64,
      hashPersonalAccessToken(tok),
    ]);

    const valid = {
      currentPassword: "old-password-123",
      newPassword: "new-password-456",
      confirmPassword: "new-password-456",
    };
    const edge = (len: number) =>
      checkPasswordChange({
        currentPassword: "current",
        newPassword: "a".repeat(len),
        confirmPassword: "a".repeat(len),
      });
    expect([
      checkPasswordChange(valid),
      checkPasswordChange({ ...valid, currentPassword: "" }),
      checkPasswordChange({ ...valid, confirmPassword: "different-password-1" }),
      checkPasswordChange({
        currentPassword: valid.newPassword,
        newPassword: valid.newPassword,
        confirmPassword: valid.newPassword,
      }),
      edge(passwordPolicy.minLength),
      edge(passwordPolicy.minLength - 1),
      edge(passwordPolicy.maxLength),
      edge(passwordPolicy.maxLength + 1),
    ]).toEqual([
      undefined,
      "current-required",
      "mismatch",
      "unchanged",
      undefined,
      "too-short",
      undefined,
      "too-long",
    ]);
    expect(
      new Set(
        (["current-required", "too-short", "too-long", "mismatch", "unchanged"] as const).map(
          passwordChangeMessage,
        ),
      ).size,
    ).toBe(5);
    expect([passwordPolicy, policy.checkPasswordChange]).toEqual([
      { minLength: 12, maxLength: 128 },
      checkPasswordChange,
    ]);

    const strong = "s".repeat(40);
    const devSecret = "local-development-secret-change-before-production";
    expect([
      kabiroSigningSecret({}),
      kabiroSigningSecret({ KABIRO_HOST: "localhost" }),
      kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: strong }),
      kabiroSigningSecret({ KABIRO_AUTH_SECRET: "short" }),
    ]).toEqual([devSecret, devSecret, strong, "short"]);
    for (const env of [
      { KABIRO_HOST: "0.0.0.0" },
      { KABIRO_BASE_URL: "https://kabiro.example.com" },
      { NODE_ENV: "production" },
      { KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: devSecret },
    ])
      expect(() => kabiroSigningSecret(env)).toThrow("KABIRO_AUTH_SECRET");
    expect(() =>
      kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: "short" }),
    ).toThrow("32 characters");
  });

  test.each([
    ["password", 0, regular, { sessionDays: 7, provider: ssoProvider }, true],
    [
      "password",
      0,
      policy.emergencyAdministratorID,
      { sessionDays: 7, provider: ssoProvider },
      false,
    ],
    ["password", 0, regular, { sessionDays: 7 }, false],
    ["sso", maxAge - 60_000, regular, { sessionDays: 7, provider: ssoProvider }, false],
    ["sso", maxAge + 60_000, regular, { sessionDays: 7, provider: ssoProvider }, true],
  ] as const)(
    "isSessionPolicyDisallowed(%s, age=%i)",
    (loginMethod, ageMs, userId, idPolicy, disallowed) => {
      expect(
        policy.isSessionPolicyDisallowed(
          { loginMethod, authenticatedAt: new Date(Date.now() - ageMs) },
          userId,
          idPolicy,
        ),
      ).toBe(disallowed);
    },
  );

  test("effectiveSessionExpiryMs caps SSO sessions at 24h and changePassword throttles failures", async () => {
    const now = Date.now();
    const sevenDays = 7 * 24 * 60 * 60_000;
    expect(
      policy.effectiveSessionExpiryMs({
        expiresAt: new Date(now + sevenDays),
        loginMethod: "password",
        authenticatedAt: new Date(now),
      }),
    ).toBe(now + sevenDays);
    expect(
      policy.effectiveSessionExpiryMs({
        expiresAt: new Date(now + sevenDays),
        loginMethod: "sso",
        authenticatedAt: new Date(now),
      }),
    ).toBe(now + maxAge);

    const { createSessionAccessHelpers } = await import("./session-access");
    let verifies = 0;
    const helpers = createSessionAccessHelpers({
      auth: {
        $context: Promise.resolve({
          password: {
            verify: async () => {
              verifies++;
              return false;
            },
            hash: async (p: string) => p,
          },
        }),
      } as never,
      database: {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [
                {
                  id: "cred-1",
                  password: "hash",
                  loginMethod: "password",
                  expiresAt: new Date(now + 60_000),
                },
              ],
            }),
          }),
        },
      } as never,
      policy: { sessionDays: 7 },
      adminEmail: undefined,
      adminPassword: undefined,
    });
    const input = {
      currentPassword: "wrong-password-1",
      newPassword: "brand-new-password-123",
      confirmPassword: "brand-new-password-123",
    };
    const kinds: string[] = [];
    for (let i = 0; i < 7; i++) {
      try {
        await helpers.changePassword(regular, "sess-1", input);
      } catch (err) {
        kinds.push((err as { kind?: string }).kind ?? "unknown");
      }
    }
    expect(verifies).toBe(5);
    expect(kinds).toEqual([
      "wrong-password",
      "wrong-password",
      "wrong-password",
      "wrong-password",
      "wrong-password",
      "locked",
      "locked",
    ]);

    // Verify synchronous concurrency cap (max 8 concurrent verifications even across await auth.$context)
    let inFlight = 0;
    let peakInFlight = 0;
    let totalConcurrentVerifies = 0;
    let releaseVerify!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const concurrentHelpers = createSessionAccessHelpers({
      auth: {
        $context: Promise.resolve({
          password: {
            verify: async () => {
              inFlight++;
              totalConcurrentVerifies++;
              peakInFlight = Math.max(peakInFlight, inFlight);
              await gate;
              inFlight--;
              return false;
            },
            hash: async (p: string) => p,
          },
        }),
      } as never,
      database: {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [
                {
                  id: "cred-2",
                  password: "hash",
                  loginMethod: "password",
                  expiresAt: new Date(now + 60_000),
                },
              ],
            }),
          }),
        },
      } as never,
      policy: { sessionDays: 7 },
      adminEmail: undefined,
      adminPassword: undefined,
    });
    const batch = Array.from({ length: 20 }, (_, i) =>
      concurrentHelpers
        .changePassword(`user-${i}`, `sess-${i}`, input)
        .then(() => "ok")
        .catch((err) => (err as { kind?: string }).kind ?? "unknown"),
    );
    await Bun.sleep(10);
    releaseVerify();
    const outcomes = await Promise.all(batch);
    expect(peakInFlight).toBe(8);
    expect(totalConcurrentVerifies).toBe(8);
    expect(outcomes.filter((k) => k === "locked")).toHaveLength(12);
  });
});
