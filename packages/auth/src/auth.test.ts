import { describe, expect, test } from "bun:test";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import {
  forgeBackchannelMetadata,
  forgeBackchannelOrigin,
  requireLocalForgeIssuer,
} from "./forge-issuer";
import * as policy from "./policy";
import { developmentSigningSecret, kabiroSigningSecret } from "./signing-secret";

describe("forge backchannel and local issuer", () => {
  test("cluster discovery retains public issuer/authorization endpoints and confines cleartext backchannels", () => {
    const publicMetadata = {
      issuer: "https://kabiro.example/api/auth",
      authorization_endpoint: "https://kabiro.example/api/auth/oauth2/authorize",
      token_endpoint: "https://kabiro.example/api/auth/oauth2/token",
      userinfo_endpoint: "https://kabiro.example/api/auth/oauth2/userinfo",
      jwks_uri: "https://kabiro.example/api/auth/jwks",
    };
    const internal = forgeBackchannelMetadata(
      publicMetadata,
      forgeBackchannelOrigin("http://kabiro.portable.svc:3000"),
    );
    expect(internal.issuer).toBe(publicMetadata.issuer);
    expect(internal.authorization_endpoint).toBe(publicMetadata.authorization_endpoint);
    expect(internal.token_endpoint).toBe("http://kabiro.portable.svc:3000/api/auth/oauth2/token");
    expect(internal.jwks_uri).toBe("http://kabiro.portable.svc:3000/api/auth/jwks");
    expect(forgeBackchannelMetadata(publicMetadata, undefined)).toBe(publicMetadata);

    expect(forgeBackchannelOrigin("https://kabiro.example")?.origin).toBe("https://kabiro.example");
    for (const value of [
      "http://kabiro.example",
      "http://kabiro.portable.svc.attacker.example",
      "http://secret@kabiro.portable.svc",
      "http://kabiro.portable.svc/path",
      "http://kabiro.portable.svc?other=origin",
      "file:///etc/passwd",
    ])
      expect(() => forgeBackchannelOrigin(value)).toThrow();
  });

  test("local Forge issuer stays exact and only installation internal host + local listener can override", () => {
    const base = "http://127.0.0.1:3000";
    for (const [b, issuer, dev, host] of [
      [base, "http://host.orb.internal:3000/api/auth", true, "host.orb.internal"],
      [base, "http://host.orb.internal:3000/api/auth", true, undefined],
      [base, "http://10.0.0.4:3000/api/auth", true, "10.0.0.4"],
    ] as const)
      expect(() => requireLocalForgeIssuer(b, issuer, dev, host)).not.toThrow();

    for (const [b, issuer, dev, host] of [
      [base, "http://192.168.139.2:3000/api/auth", true, "host.orb.internal"],
      [base, "http://host.orb.internal:3000/api/auth", false, "host.orb.internal"],
      [base, "http://10.0.0.5:3000/api/auth", true, "10.0.0.4"],
      [base, "http://10.0.0.4:3001/api/auth", true, "10.0.0.4"],
      [base, "https://10.0.0.4:3000/api/auth", true, "10.0.0.4"],
      [base, "http://10.0.0.4:3000/api/auth?redirect=other", true, "10.0.0.4"],
      [base, "http://user:pass@10.0.0.4:3000/api/auth", true, "10.0.0.4"],
      [base, "http://10.0.0.4:3000/api/auth", false, "10.0.0.4"],
      ["https://kabiro.example", "http://10.0.0.4/api/auth", true, "10.0.0.4"],
    ] as const)
      expect(() => requireLocalForgeIssuer(b, issuer, dev, host)).toThrow();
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
  const maxAge = policy.SSO_SESSION_MAX_AGE_MS;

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
      "rejects identity-test sessions for emergency administrator",
      "identity-test",
      0,
      adminId,
      { sessionDays: 7 },
      true,
    ],
    [
      "rejects non-emergency sessions during emergencyOnly recovery",
      "sso",
      0,
      regularUserId,
      { sessionDays: 7, emergencyOnly: true },
      true,
    ],
    [
      "allows emergency administrator during emergencyOnly recovery",
      "emergency",
      0,
      adminId,
      { sessionDays: 7, emergencyOnly: true },
      false,
    ],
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
      expect(policy.SSO_SESSION_MAX_AGE_MS).toBe(24 * 60 * 60_000);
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

  test("development fallback, non-loopback refusals, and secret length bounds", () => {
    expect(kabiroSigningSecret({})).toBe(developmentSigningSecret);
    expect(kabiroSigningSecret({ KABIRO_HOST: "localhost" })).toBe(developmentSigningSecret);
    for (const environment of [
      { KABIRO_HOST: "0.0.0.0" },
      { KABIRO_BASE_URL: "https://kabiro.example.com" },
      { NODE_ENV: "production" },
      { KABIRO_HOST: "0.0.0.0", KABIRO_AUTH_SECRET: developmentSigningSecret },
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
