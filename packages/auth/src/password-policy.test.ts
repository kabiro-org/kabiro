import { expect, test } from "bun:test";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import * as policy from "./policy";

const valid = {
  currentPassword: "old-password-123",
  newPassword: "new-password-456",
  confirmPassword: "new-password-456",
};

test("a valid change passes and every refusal has its own explicit message", () => {
  expect(checkPasswordChange(valid)).toBeUndefined();
  expect(checkPasswordChange({ ...valid, currentPassword: "" })).toBe("current-required");
  expect(checkPasswordChange({ ...valid, newPassword: "short", confirmPassword: "short" })).toBe(
    "too-short",
  );
  const long = "x".repeat(passwordPolicy.maxLength + 1);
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
});

test("length bounds match sign-in and the account policy is exported from policy.ts", () => {
  expect(passwordPolicy).toEqual({ minLength: 12, maxLength: 128 });
  expect(policy.checkPasswordChange).toBe(checkPasswordChange);
  expect(policy.PasswordChangeError).toBeDefined();
});

test("the exact length limits are accepted and one character beyond is not", () => {
  const edge = (length: number) => {
    const password = "a".repeat(length);
    return checkPasswordChange({
      currentPassword: "current",
      newPassword: password,
      confirmPassword: password,
    });
  };
  expect(edge(passwordPolicy.minLength)).toBeUndefined();
  expect(edge(passwordPolicy.minLength - 1)).toBe("too-short");
  expect(edge(passwordPolicy.maxLength)).toBeUndefined();
  expect(edge(passwordPolicy.maxLength + 1)).toBe("too-long");
});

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

test.each([
  {
    name: "rejects identity-test sessions for emergency administrator",
    loginMethod: "identity-test",
    ageMs: 0,
    userId: policy.emergencyAdministratorID,
    identityPolicy: { sessionDays: 7 },
    disallowed: true,
  },
  {
    name: "rejects non-emergency sessions during emergencyOnly recovery",
    loginMethod: "sso",
    ageMs: 0,
    userId: regularUserId,
    identityPolicy: { sessionDays: 7, emergencyOnly: true },
    disallowed: true,
  },
  {
    name: "allows emergency administrator during emergencyOnly recovery",
    loginMethod: "emergency",
    ageMs: 0,
    userId: policy.emergencyAdministratorID,
    identityPolicy: { sessionDays: 7, emergencyOnly: true },
    disallowed: false,
  },
  {
    name: "rejects non-emergency password sessions when company SSO provider is active",
    loginMethod: "password",
    ageMs: 0,
    userId: regularUserId,
    identityPolicy: { sessionDays: 7, provider: ssoProvider },
    disallowed: true,
  },
  {
    name: "allows emergency administrator password sessions when company SSO provider is active",
    loginMethod: "password",
    ageMs: 0,
    userId: policy.emergencyAdministratorID,
    identityPolicy: { sessionDays: 7, provider: ssoProvider },
    disallowed: false,
  },
  {
    name: "allows local password sessions when no company SSO provider is active",
    loginMethod: "password",
    ageMs: 0,
    userId: regularUserId,
    identityPolicy: { sessionDays: 7 },
    disallowed: false,
  },
  {
    name: "allows fresh SSO sessions within SSO_SESSION_MAX_AGE_MS",
    loginMethod: "sso",
    ageMs: policy.SSO_SESSION_MAX_AGE_MS - 60_000,
    userId: regularUserId,
    identityPolicy: { sessionDays: 7, provider: ssoProvider },
    disallowed: false,
  },
  {
    name: "rejects SSO sessions older than SSO_SESSION_MAX_AGE_MS",
    loginMethod: "sso",
    ageMs: policy.SSO_SESSION_MAX_AGE_MS + 60_000,
    userId: regularUserId,
    identityPolicy: { sessionDays: 7, provider: ssoProvider },
    disallowed: true,
  },
])(
  "isSessionPolicyDisallowed $name",
  ({ loginMethod, ageMs, userId, identityPolicy, disallowed }) => {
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
