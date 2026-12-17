import { z } from "zod";
import { nonNegInt, trimmed } from "./schema-primitives";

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
  .superRefine((v, ctx) => {
    if (v.mode === "oidc" && (!v.issuer || !v.clientID || !v.clientSecret || !v.domain))
      ctx.addIssue({
        code: "custom",
        message: "Company sign-in requires issuer, client ID, client secret and domain",
      });
    if (v.mode === "local" && (v.issuer || v.clientID || v.clientSecret || v.directoryToken))
      ctx.addIssue({ code: "custom", message: "Local sign-in does not use provider credentials" });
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

export type IdentityConfigurationView = {
  version: number;
  mode: z.output<typeof identityMode>;
  sessionDays: number;
  issuer: string | null;
  clientID: string | null;
  domain: string | null;
  directoryEnabled: boolean;
  storeConfigured: boolean;
};

export const passwordPolicy = { minLength: 12, maxLength: 128 } as const;

const PASSWORD_CHANGE_MESSAGES = {
  "current-required": "Enter your current password.",
  mismatch: "The new password and its confirmation differ.",
  "too-short": `The new password needs at least ${passwordPolicy.minLength} characters.`,
  "too-long": `The new password can have at most ${passwordPolicy.maxLength} characters.`,
  unchanged: "Choose a new password that differs from the current one.",
} as const;
type PasswordChangeRefusal = keyof typeof PASSWORD_CHANGE_MESSAGES;

export const passwordChangeMessage = (refusal: PasswordChangeRefusal) =>
  PASSWORD_CHANGE_MESSAGES[refusal];

export class PasswordChangeError extends Error {
  constructor(
    readonly kind: "refused" | "wrong-password" | "locked" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "PasswordChangeError";
  }
}

export function checkPasswordChange(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): PasswordChangeRefusal | undefined {
  if (!input.currentPassword) return "current-required";
  if (input.newPassword.length < passwordPolicy.minLength) return "too-short";
  if (input.newPassword.length > passwordPolicy.maxLength) return "too-long";
  if (input.newPassword !== input.confirmPassword) return "mismatch";
  return input.newPassword === input.currentPassword ? "unchanged" : undefined;
}
