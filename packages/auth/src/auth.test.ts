import { describe, expect, test } from "bun:test";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import { extractBearerToken, hashPersonalAccessToken } from "./pat";
import * as policy from "./policy";
import { kabiroSigningSecret } from "./signing-secret";

describe("personal access tokens", () => {
  test("extracts kabiro_pat_ Bearer tokens and produces deterministic SHA-256 digests", () => {
    const token = "kabiro_pat_0123456789abcdef0123456789abcdef";
    expect(
      extractBearerToken(
        new Request("https://kabiro.example/api/mcp", {
          headers: { authorization: `Bearer ${token}` },
        }),
      ),
    ).toBe(token);
    expect(
      extractBearerToken(
        new Request("https://kabiro.example/api/mcp", {
          headers: { authorization: "Bearer other_token" },
        }),
      ),
    ).toBeNull();
    expect(extractBearerToken(new Request("https://kabiro.example/api/mcp"))).toBeNull();
    expect(hashPersonalAccessToken(token)).toHaveLength(64);
    expect(hashPersonalAccessToken(token)).toBe(hashPersonalAccessToken(token));
  });
});

describe("password policy and session rules", () => {
  const valid = {
    currentPassword: "old-password-123",
    newPassword: "new-password-456",
    confirmPassword: "new-password-456",
  };
  const ssoProvider: NonNullable<policy.IdentityPolicy["provider"]> = {
    providerId: "company",
    domain: "company.test",
    oidcConfig: {
      issuer: "https://identity.example.test",
      discoveryEndpoint: "https://identity.example.test/.well-known/openid-configuration",
      clientId: "kabiro",
      clientSecret: "secret",
      pkce: true,
      scopes: ["openid", "profile", "email"],
    },
  };
  const regularUserId = "01994a7d-0000-7000-8000-000000000002";
  const adminId = policy.emergencyAdministratorID;
  const maxAge = 24 * 60 * 60_000;

  test("password validation, exact length bounds, explicit refusal messages, and policy exports", () => {
    const long = "x".repeat(passwordPolicy.maxLength + 1);
    expect(checkPasswordChange(valid)).toBeUndefined();
    expect(checkPasswordChange({ ...valid, currentPassword: "" })).toBe("current-required");
    expect(checkPasswordChange({ ...valid, newPassword: "short", confirmPassword: "short" })).toBe(
      "too-short",
    );
    expect(checkPasswordChange({ ...valid, newPassword: long, confirmPassword: long })).toBe(
      "too-long",
    );
    expect(checkPasswordChange({ ...valid, confirmPassword: "different-password-1" })).toBe(
      "mismatch",
    );
    expect(
      checkPasswordChange({
        currentPassword: valid.newPassword,
        newPassword: valid.newPassword,
        confirmPassword: valid.newPassword,
      }),
    ).toBe("unchanged");
    const messages = (
      ["current-required", "too-short", "too-long", "mismatch", "unchanged"] as const
    ).map(passwordChangeMessage);
    expect(new Set(messages).size).toBe(5);
    expect(passwordChangeMessage("too-short")).toContain(String(passwordPolicy.minLength));

    expect(passwordPolicy).toEqual({ minLength: 12, maxLength: 128 });
    expect(policy.checkPasswordChange).toBe(checkPasswordChange);
    expect(policy.PasswordChangeError).toBeDefined();

    const edge = (len: number) =>
      checkPasswordChange({
        currentPassword: "current",
        newPassword: "a".repeat(len),
        confirmPassword: "a".repeat(len),
      });
    expect(edge(passwordPolicy.minLength)).toBeUndefined();
    expect(edge(passwordPolicy.minLength - 1)).toBe("too-short");
    expect(edge(passwordPolicy.maxLength)).toBeUndefined();
    expect(edge(passwordPolicy.maxLength + 1)).toBe("too-long");
  });

  test.each([
    [
      "rejects non-emergency password sessions when company SSO provider is active",
      "password",
      0,
      regularUserId,
      { sessionDays: 7, provider: ssoProvider },
      true,
    ],
    [
      "allows emergency administrator password sessions when company SSO provider is active",
      "password",
      0,
      adminId,
      { sessionDays: 7, provider: ssoProvider },
      false,
    ],
    [
      "allows local password sessions when no company SSO provider is active",
      "password",
      0,
      regularUserId,
      { sessionDays: 7 },
      false,
    ],
    [
      "allows fresh SSO sessions within SSO_SESSION_MAX_AGE_MS",
      "sso",
      maxAge - 60_000,
      regularUserId,
      { sessionDays: 7, provider: ssoProvider },
      false,
    ],
    [
      "rejects SSO sessions older than SSO_SESSION_MAX_AGE_MS",
      "sso",
      maxAge + 60_000,
      regularUserId,
      { sessionDays: 7, provider: ssoProvider },
      true,
    ],
  ] as const)(
    "isSessionPolicyDisallowed %s",
    (_name, loginMethod, ageMs, userId, identityPolicy, disallowed) => {
      expect(
        policy.isSessionPolicyDisallowed(
          { loginMethod, authenticatedAt: new Date(Date.now() - ageMs) },
          userId,
          identityPolicy,
        ),
      ).toBe(disallowed);
    },
  );
});

describe("kabiro signing secret", () => {
  const strong = "s".repeat(40);
  const devSecret = "local-development-secret-change-before-production";

  test("development fallback, non-loopback refusals, and secret length bounds", () => {
    expect(kabiroSigningSecret({})).toBe(devSecret);
    expect(kabiroSigningSecret({ KABIRO_HOST: "localhost" })).toBe(devSecret);
    for (const environment of [
      { KABIRO_HOST: "0.0.0.0" },
      { KABIRO_BASE_URL: "https://kabiro.example.com" },
      { NODE_ENV: "production" },
      { KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: devSecret },
    ])
      expect(() => kabiroSigningSecret(environment)).toThrow("KABIRO_AUTH_SECRET");

    expect(kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: strong })).toBe(
      strong,
    );
    expect(() =>
      kabiroSigningSecret({ KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: "short" }),
    ).toThrow("32 characters");
    expect(kabiroSigningSecret({ KABIRO_AUTH_SECRET: "short" })).toBe("short");
  });
});
