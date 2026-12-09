import { nonNegInt, trimmed } from "./schema-primitives";
import { z } from "zod";

const identityMode = z.enum(["local", "oidc"]);

export const identityConfiguration = z
  .strictObject({
    mode: identityMode,
    sessionDays: z.int().min(1).max(30),
    issuer: z.url().max(2048).optional(),
    clientID: trimmed(512).optional(),
    clientSecret: z.string().min(16).max(4096).optional(),
    domain: trimmed(253).optional(),
    directoryToken: z.string().min(32).max(4096).optional(),
    directorySubjectClaim: z
      .string()
      .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/)
      .default("oid"),
  })
  .superRefine((value, context) => {
    if (
      value.mode === "oidc" &&
      (!value.issuer || !value.clientID || !value.clientSecret || !value.domain)
    )
      context.addIssue({
        code: "custom",
        message: "Company sign-in requires issuer, client ID, client secret and domain",
      });
    if (
      value.mode === "local" &&
      (value.issuer || value.clientID || value.clientSecret || value.directoryToken)
    )
      context.addIssue({
        code: "custom",
        message: "Local sign-in does not use provider credentials",
      });
  });

export const identityConfigurationWrite = z.strictObject({
  commandID: z.uuid(),
  version: nonNegInt,
  configuration: identityConfiguration,
});

export type IdentityConfiguration = z.output<typeof identityConfiguration>;

export function identityMetadata(configuration: IdentityConfiguration) {
  const { clientSecret: _, directoryToken, ...metadata } = configuration;
  return { ...metadata, directoryEnabled: Boolean(directoryToken) };
}

export const identityConfigurationView = z.object({
  version: nonNegInt,
  mode: identityMode,
  sessionDays: z.int().min(1).max(30),
  issuer: z.string().nullable(),
  clientID: z.string().nullable(),
  domain: z.string().nullable(),
  directoryEnabled: z.boolean(),
  storeConfigured: z.boolean(),
  candidates: z.array(
    z.object({
      commandID: z.uuid(),
      mode: identityMode,
      issuer: z.string().nullable(),
      state: z.enum(["write-intended", "saved", "active", "superseded"]),
      tested: z.boolean(),
    }),
  ),
});

export const passwordPolicy = { minLength: 12, maxLength: 128 } as const;

export type PasswordChangeRefusal =
  | "current-required"
  | "mismatch"
  | "too-short"
  | "too-long"
  | "unchanged";

const passwordChangeMessages: Record<PasswordChangeRefusal, string> = {
  "current-required": "Enter your current password.",
  mismatch: "The new password and its confirmation differ.",
  "too-short": `The new password needs at least ${passwordPolicy.minLength} characters.`,
  "too-long": `The new password can have at most ${passwordPolicy.maxLength} characters.`,
  unchanged: "Choose a new password that differs from the current one.",
};

export function passwordChangeMessage(refusal: PasswordChangeRefusal) {
  return passwordChangeMessages[refusal];
}

export class PasswordChangeError extends Error {
  constructor(
    readonly kind: "refused" | "wrong-password" | "locked" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "PasswordChangeError";
  }
}

/** Public password rules do not depend on the authentication adapter or stored hash. */
export function checkPasswordChange(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): PasswordChangeRefusal | undefined {
  if (!input.currentPassword) return "current-required";
  if (input.newPassword.length < passwordPolicy.minLength) return "too-short";
  if (input.newPassword.length > passwordPolicy.maxLength) return "too-long";
  if (input.newPassword !== input.confirmPassword) return "mismatch";
  if (input.newPassword === input.currentPassword) return "unchanged";
  return undefined;
}
